"""Automatic renewal of this service's OWN MQTT client certificate.

Python twin of packages/mqtt-cert-renewer (Node). The service keeps its files in
its own folder (MQTT_CREDENTIALS_DIR: ca.crt, client.crt, client.key); nothing
is shared with another module or host.

Flow, every check_interval_hours (policy from the broker gateway):
  GET  /v1/self/renewal  over mTLS with the current certificate -> renewNow / rotateKey
  POST /v1/self/renew    CSR of a NEW key (rotate) or nothing (same key)
  write the new files durably, call on_renewed(ca, cert, key) so the MQTT
  client reconnects, report the result.
Offline, the local schedule (renew_before_days) still decides; every failure
is retried with exponential backoff + jitter.

Power-loss safety (same order as the Node version):
  1. renewal-pending.json (0600, fsync) with the request id, the NEW key and its
     CSR, before anything is sent: a restart replays the same request and gets
     the same certificate (gateway + PKI are idempotent by request id);
  2. client.crt.new / client.key.new (fsync);  3. current pair -> .prev;
  4. rename key.new -> key, crt.new -> crt, fsync the folder, drop pending.
load() always returns a MATCHING pair and repairs an interrupted commit.

Only the TLS certificate / private key are renewed here; the HMAC message key
(MQTT_HMAC_SECRET) and Ascon keys are separate and never touched.

Requires: cryptography (requirements.txt).
"""
import base64
import http.client
import json
import os
import random
import secrets
import ssl
import tempfile
import threading
import time
from datetime import datetime, timezone
from urllib.parse import urlparse

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

HOUR = 3600.0
DAY = 24 * HOUR


def _fsync_dir(path):
    if os.name != "posix":
        return  # os.replace is atomic on Windows; directories cannot be fsync'ed
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_durable(path, data, mode=0o600):
    if isinstance(data, str):
        data = data.encode("utf-8")
    folder = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".", suffix=".tmp", dir=folder)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp, mode)
    os.replace(tmp, path)
    _fsync_dir(folder)


def _read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


def _not_after(cert):
    value = getattr(cert, "not_valid_after_utc", None)
    if value is None:  # cryptography < 42
        value = cert.not_valid_after.replace(tzinfo=timezone.utc)
    return value.timestamp()


def pair_info(cert_pem, key_pem, passphrase=None):
    """{'cert', 'not_after', 'fingerprint256'} when cert and key match, else None."""
    if not cert_pem or not key_pem:
        return None
    try:
        cert = x509.load_pem_x509_certificate(cert_pem)
        key = serialization.load_pem_private_key(key_pem, password=passphrase.encode() if passphrase else None)
        spki = serialization.PublicFormat.SubjectPublicKeyInfo
        if cert.public_key().public_bytes(serialization.Encoding.DER, spki) != key.public_key().public_bytes(serialization.Encoding.DER, spki):
            return None
        fp = cert.fingerprint(hashes.SHA256()).hex().upper()
        return {"cert": cert, "not_after": _not_after(cert), "fingerprint256": ":".join(fp[i:i + 2] for i in range(0, len(fp), 2))}
    except Exception:  # noqa: BLE001 - any parse error means "not a usable pair"
        return None


class RenewalError(Exception):
    def __init__(self, message, status=0, code="error", retryable=True):
        super().__init__(message)
        self.status = status
        self.code = code
        self.retryable = retryable


class CertRenewer:
    def __init__(self, client_id, ca_file, cert_file, key_file, gateway_url, on_renewed=None,
                 renew_before_days=30, check_interval_hours=12, retry_min_minutes=5, retry_max_minutes=360,
                 rotate_key=None, recovery=False, passphrase=None, server_ca=None, transport=None, log=print):
        if not gateway_url or not gateway_url.lower().startswith("https://"):
            raise ValueError("MQTT renewal gateway URL must use https://")
        self.client_id = client_id
        self.files = {"ca": ca_file, "cert": cert_file, "key": key_file}
        folder = os.path.dirname(os.path.abspath(cert_file))
        self.pending_file = os.path.join(folder, "renewal-pending.json")
        self.state_file = os.path.join(folder, "renewal-state.json")
        self.gateway = urlparse(gateway_url)
        self.on_renewed = on_renewed or (lambda ca, cert, key: None)
        self.policy = {"renewBeforeDays": renew_before_days, "checkIntervalHours": check_interval_hours,
                       "retryMinMinutes": retry_min_minutes, "retryMaxMinutes": retry_max_minutes, "rotateKey": rotate_key}
        self.rotate_override = rotate_key
        self.recovery = recovery
        self.passphrase = passphrase
        self.server_ca = server_ca
        self.transport = transport or self._https
        self.log = log
        self.failures = 0
        self.state = {"state": "idle"}
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = None

    # ---- files ------------------------------------------------------------
    def _pending(self):
        raw = _read(self.pending_file)
        if not raw:
            return None
        try:
            return json.loads(raw)
        except ValueError:
            self.log("[cert-renewer] pending file unreadable, ignored")
            return None

    def _commit(self, cert_pem, key_pem, keep_prev=True):
        c, k = self.files["cert"], self.files["key"]
        write_durable(c + ".new", cert_pem)
        write_durable(k + ".new", key_pem)
        cur_c, cur_k = _read(c), _read(k)
        if keep_prev and pair_info(cur_c, cur_k, self.passphrase):
            write_durable(c + ".prev", cur_c)
            write_durable(k + ".prev", cur_k)
        os.replace(k + ".new", k)
        os.replace(c + ".new", c)
        _fsync_dir(os.path.dirname(os.path.abspath(c)))

    def load(self):
        """(ca, cert, key, info) of the best matching pair; repairs an interrupted commit."""
        c, k = self.files["cert"], self.files["key"]
        cert, key = _read(c), _read(k)
        pending = self._pending()
        pending_key = pending["keyPem"].encode() if pending and pending.get("keyPem") else None
        candidates = [
            ("current", cert, key),
            ("new", _read(c + ".new"), _read(k + ".new")),
            ("new-cert+current-key", _read(c + ".new"), key),
            ("new-cert+pending-key", _read(c + ".new") or cert, pending_key),
            ("current-cert+new-key", cert, _read(k + ".new")),
            ("prev", _read(c + ".prev"), _read(k + ".prev")),
        ]
        best = None
        for name, cp, kp in candidates:
            info = pair_info(cp, kp, self.passphrase)
            if info and (best is None or info["not_after"] > best[3]["not_after"]):
                best = (name, cp, kp, info)
        if best is None:
            raise RuntimeError("No matching MQTT certificate / private key pair in " + os.path.dirname(os.path.abspath(c)))
        if best[0] != "current":
            self.log('[cert-renewer] repairing credentials from "%s" (interrupted renewal)' % best[0])
            self._commit(best[1], best[2], keep_prev=best[0] != "prev")
        ca = _read(self.files["ca"])
        if not ca:
            raise RuntimeError("MQTT CA certificate not found: " + self.files["ca"])
        return ca, best[1], best[2], best[3]

    def _set_state(self, **patch):
        self.state.update(patch)
        try:
            write_durable(self.state_file, json.dumps(dict(self.state, clientId=self.client_id), indent=1), 0o644)
        except OSError as error:
            self.log("[cert-renewer] state not saved: %s" % error)

    # ---- gateway ----------------------------------------------------------
    def _https(self, method, path, body, cert_file, key_file):
        context = ssl.create_default_context(ssl.Purpose.SERVER_AUTH, cafile=self.server_ca or self.files["ca"])
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert_file, key_file, password=self.passphrase)
        conn = http.client.HTTPSConnection(self.gateway.hostname, self.gateway.port or 443, context=context, timeout=20)
        try:
            payload = json.dumps(body).encode() if body is not None else None
            headers = {"Accept": "application/json"}
            if payload is not None:
                headers["Content-Type"] = "application/json"
            conn.request(method, path, body=payload, headers=headers)
            res = conn.getresponse()
            data = res.read()
        except (OSError, http.client.HTTPException) as error:
            raise RenewalError(str(error), status=0, code="unreachable") from error
        finally:
            conn.close()
        try:
            parsed = json.loads(data or b"{}")
        except ValueError:
            parsed = {}
        if 200 <= res.status < 300:
            return parsed
        err = parsed.get("error") or {}
        raise RenewalError(err.get("message") or "HTTP %d" % res.status, status=res.status,
                           code=err.get("code") or "http_%d" % res.status, retryable=res.status >= 500 or res.status == 429)

    def _call(self, method, path, body=None):
        return self.transport(method, path, body, self.files["cert"], self.files["key"])

    # ---- renewal ----------------------------------------------------------
    def _renew(self, info, key_pem, use_recovery=False):
        pending = self._pending()
        if pending and pending.get("fromFingerprint256") not in (None, info["fingerprint256"]):
            pending = None  # stale: made from another certificate
        if not pending:
            rotate = self.policy.get("rotateKey") is not False
            pending = {"requestId": secrets.token_urlsafe(12), "fromFingerprint256": info["fingerprint256"],
                       "createdAt": datetime.now(timezone.utc).isoformat(), "mode": "rotate" if rotate else "renew"}
            if rotate:
                new_key = ec.generate_private_key(ec.SECP256R1())
                enc = serialization.BestAvailableEncryption(self.passphrase.encode()) if self.passphrase else serialization.NoEncryption()
                pending["keyPem"] = new_key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, enc).decode()
                csr = (x509.CertificateSigningRequestBuilder()
                       .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, self.client_id)]))
                       .sign(new_key, hashes.SHA256()))
                # Kept with the key: a replay must send the very same request.
                pending["csr"] = csr.public_bytes(serialization.Encoding.PEM).decode()
            write_durable(self.pending_file, json.dumps(pending))  # BEFORE the request
        body = {"requestId": pending["requestId"]}
        if pending.get("csr"):
            body["csr"] = pending["csr"]
        self._set_state(state="renewing")
        out = self._call("POST", "/v1/self/recover" if use_recovery else "/v1/self/renew", body)
        new_key_pem = pending["keyPem"].encode() if pending.get("keyPem") else key_pem
        new_cert_pem = out["certificate"].encode()
        new_info = pair_info(new_cert_pem, new_key_pem, self.passphrase)
        cn = new_info["cert"].subject.get_attributes_for_oid(NameOID.COMMON_NAME) if new_info else []
        if not new_info or not cn or cn[0].value != self.client_id:
            raise RenewalError("Gateway returned a certificate that does not match the key / clientId", code="invalid_response")
        self._commit(new_cert_pem, new_key_pem)
        try:
            os.remove(self.pending_file)
            _fsync_dir(os.path.dirname(self.pending_file))
        except FileNotFoundError:
            pass
        self.log("[cert-renewer] %s %s: new certificate valid until %s%s" % (
            self.client_id, out.get("operation", pending["mode"]), out.get("notAfter"),
            ", old one accepted until " + out["graceUntil"] if out.get("graceUntil") else ""))
        self._set_state(state="issued", notAfter=out.get("notAfter"), fingerprint256=new_info["fingerprint256"], lastError=None)
        # The broker registered the new pair before answering: it is kept even if
        # this reconnect fails (the MQTT client keeps retrying; .prev holds the old pair).
        ca, cert, key, _ = self.load()
        try:
            self.on_renewed(ca, cert, key)
            self._set_state(state="switched")
            self._report("switched")
        except Exception as error:  # noqa: BLE001
            self._set_state(state="failed", lastError="reconnect with the new certificate failed: %s" % error)
            self._report("failed", "reconnect failed: %s" % error)
        return out

    def _report(self, state, error=None):
        try:
            self._call("POST", "/v1/self/report", {"state": state, "error": error})
        except RenewalError:
            pass

    def _tick(self):
        ca, cert_pem, key_pem, info = self.load()
        now = time.time()
        self._set_state(notAfter=datetime.fromtimestamp(info["not_after"], timezone.utc).isoformat(),
                        fingerprint256=info["fingerprint256"], lastCheckAt=datetime.now(timezone.utc).isoformat())
        if now >= info["not_after"]:
            self._set_state(state="expired", lastError="certificate expired")
            self.log("[cert-renewer] %s: certificate EXPIRED. %s" % (self.client_id,
                     "Trying recovery (needs an admin recovery ticket)." if self.recovery else "Ask an administrator for a recovery ticket or re-enrol."))
            if not self.recovery:
                return self.policy["retryMaxMinutes"] * 60
            self._renew(info, key_pem, use_recovery=True)
            return self.policy["checkIntervalHours"] * HOUR
        renew_now = self._pending() is not None
        try:
            st = self._call("GET", "/v1/self/renewal")
            for field in ("renewBeforeDays", "checkIntervalHours", "retryMinMinutes", "retryMaxMinutes"):
                if st.get(field):
                    self.policy[field] = st[field]
            self.policy["rotateKey"] = self.rotate_override if self.rotate_override is not None else st.get("rotateKey")
            renew_now = renew_now or bool(st.get("renewNow"))
            self._set_state(renewAfter=st.get("renewAfter"), state="due" if renew_now else "ok")
        except RenewalError as error:
            renew_after = info["not_after"] - self.policy["renewBeforeDays"] * DAY
            renew_now = renew_now or now >= renew_after
            self._set_state(renewAfter=datetime.fromtimestamp(renew_after, timezone.utc).isoformat(),
                            lastError="status check failed: %s" % error)
            if not renew_now:
                raise
        if renew_now:
            self._renew(info, key_pem)
        return self.policy["checkIntervalHours"] * HOUR

    def _backoff(self):
        low = self.policy["retryMinMinutes"] * 60
        high = self.policy["retryMaxMinutes"] * 60
        delay = min(high, low * 2 ** min(max(self.failures - 1, 0), 16))
        return delay * (0.75 + random.random() / 2)

    def check_now(self):
        """One check; returns the number of seconds until the next one."""
        with self._lock:
            try:
                wait = self._tick()
                self.failures = 0
            except Exception as error:  # noqa: BLE001 - keep the loop alive
                self.failures += 1
                status = getattr(error, "status", 0)
                retryable = getattr(error, "retryable", True) and not (400 <= status < 500 and status not in (409, 429))
                wait = self._backoff() if retryable else self.policy["checkIntervalHours"] * HOUR
                self._set_state(state="expired" if self.state.get("state") == "expired" else "failed",
                                lastError="%s: %s" % (getattr(error, "code", type(error).__name__), error))
                self.log("[cert-renewer] %s renewal check failed: %s; next try in %d min" % (self.client_id, error, wait // 60))
            self._set_state(nextCheckAt=datetime.fromtimestamp(time.time() + wait, timezone.utc).isoformat())
            return wait

    def start(self):
        def run():
            wait = 5 + random.random() * 25
            while not self._stop.wait(wait):
                wait = self.check_now()
        self._thread = threading.Thread(target=run, name="mqtt-cert-renewer", daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()


def renewer_from_env(client_id, ca_file, cert_file, key_file, on_renewed, env=os.environ, log=print):
    """MQTT_RENEWAL_URL unset -> None (renewal off)."""
    url = env.get("MQTT_RENEWAL_URL")
    if not url:
        return None
    rotate = env.get("MQTT_RENEWAL_ROTATE_KEY")
    return CertRenewer(
        client_id, ca_file, cert_file, key_file, url, on_renewed=on_renewed,
        renew_before_days=int(env.get("MQTT_RENEWAL_BEFORE_DAYS") or 30),
        check_interval_hours=int(env.get("MQTT_RENEWAL_CHECK_HOURS") or 12),
        rotate_key=None if not rotate else rotate == "true",
        recovery=env.get("MQTT_RENEWAL_RECOVERY") == "true",
        passphrase=env.get("MQTT_CLIENT_KEY_PASSPHRASE") or None,
        server_ca=env.get("MQTT_RENEWAL_SERVER_CA") or None,
        log=log)


def paho_reconnect(client, tls_context_factory):
    """on_renewed for paho-mqtt: new TLS context from the renewed files, then reconnect.

    paho refuses a second tls_set_context(), so the configured context is
    cleared first (works with paho-mqtt 1.6 and 2.x). Call with the network
    loop running in a background thread (loop_start)."""
    def on_renewed(ca, cert, key):
        client._ssl_context = None  # pylint: disable=protected-access
        client.tls_set_context(tls_context_factory())
        client.reconnect()
    return on_renewed
