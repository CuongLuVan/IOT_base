"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {execFileSync} = require("child_process");

/**
 * ECDSA P-256 client certificates signed by the broker CA in MQTT_CERTS (moved
 * here from document.controller.js so device and user-account certificates
 * share one implementation). Requires the openssl CLI.
 */
function runOpenSSL(args) {
    return execFileSync("openssl", args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
    });
}

// Names already used by the broker PKI in MQTT_CERTS.
const RESERVED_CERT_NAMES = ["ca", "server", "pki"];
// Device EEPROM regions (define_All.h: MTLS_*_MAX_LENGTH, without the '\0').
const MTLS_LIMITS = {caCertificate: 703, certificate: 767, deviceKey: 255};

// Keeps only the requested PEM block, so the files and the API response hold
// no openssl text such as "Bag Attributes" or EC PARAMETERS.
function cleanPem(text, label) {
    const pattern = new RegExp("-----BEGIN " + label + "-----[\\s\\S]+?-----END " + label + "-----");
    const block = String(text).match(pattern);
    if (!block) {
        throw new Error("No " + label + " PEM block found.");
    }
    return block[0].split(/\r?\n/).map(function(line) { return line.trim(); })
        .filter(Boolean).join("\n") + "\n";
}

function getCertificatePaths(certDirectory, mqttId) {
    return {
        caCertificate: path.join(certDirectory, "ca.crt"),
        caPrivateKey: path.join(certDirectory, "ca.key"),
        certificate: path.join(certDirectory, mqttId + ".crt"),
        privateKey: path.join(certDirectory, mqttId + ".key"),
        deviceKey: path.join(certDirectory, mqttId + ".esp.key"),
        csr: path.join(certDirectory, mqttId + ".csr"),
        ext: path.join(certDirectory, mqttId + ".ext"),
    };
}

function readCertificateFiles(paths) {
    const labels = {
        caCertificate: "CERTIFICATE",
        certificate: "CERTIFICATE",
        privateKey: "PRIVATE KEY",
        deviceKey: "EC PRIVATE KEY",
    };
    const files = {};
    Object.keys(labels).forEach(function(key) {
        // Certificates made by generate_ecdsa_certs.ps1 may lack <id>.esp.key.
        const raw = key === "deviceKey" && !fs.existsSync(paths.deviceKey) ?
            runOpenSSL(["ec", "-in", paths.privateKey, "-no_public"]) :
            fs.readFileSync(paths[key], "utf8");
        const content = cleanPem(raw, labels[key]);
        files[key] = {
            name: path.basename(paths[key]),
            size: Buffer.byteLength(content),
            maxSize: MTLS_LIMITS[key] || null,
            content,
        };
    });
    return files;
}

function writePem(filePath, content, flag) {
    fs.writeFileSync(filePath, content, {encoding: "ascii", flag: flag || "w", mode: 0o600});
}

// Creates <clientId>.key / .esp.key / .crt signed by ca.crt + ca.key; CN = clientId
// (the broker matches the CN / fingerprint with mqtt_device_certs.json). Created
// files are pushed to createdFiles so the caller can remove them on failure.
// Returns {paths, files, fingerprint256}. The caller removes paths.csr / paths.ext.
function issueClientCertificate(certDirectory, clientId, createdFiles) {
    const paths = getCertificatePaths(certDirectory, clientId);
    if ([paths.certificate, paths.privateKey, paths.deviceKey].some(fs.existsSync)) {
        throw new Error("An MQTT certificate already exists for " + clientId + ".");
    }
    writePem(paths.ext, [
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature",
        "extendedKeyUsage=clientAuth",
        "subjectKeyIdentifier=hash",
        "authorityKeyIdentifier=keyid,issuer",
        "",
    ].join("\n"));
    createdFiles.push(paths.privateKey);
    writePem(paths.privateKey, cleanPem(runOpenSSL([
        "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256",
        "-pkeyopt", "ec_param_enc:named_curve",
    ]), "PRIVATE KEY"), "wx");
    // SEC1 key without the public key: the smallest form, for the device EEPROM.
    createdFiles.push(paths.deviceKey);
    writePem(paths.deviceKey, cleanPem(runOpenSSL([
        "ec", "-in", paths.privateKey, "-no_public",
    ]), "EC PRIVATE KEY"), "wx");
    runOpenSSL([
        "req", "-new", "-key", paths.privateKey, "-out", paths.csr,
        "-subj", "/CN=" + clientId,
    ]);
    createdFiles.push(paths.certificate);
    writePem(paths.certificate, cleanPem(runOpenSSL([
        "x509", "-req", "-in", paths.csr, "-CA", paths.caCertificate,
        "-CAkey", paths.caPrivateKey, "-set_serial",
        "0x" + crypto.randomBytes(16).toString("hex"),
        "-days", "3650", "-sha256", "-extfile", paths.ext,
    ]), "CERTIFICATE"), "wx");

    const files = readCertificateFiles(paths);
    Object.keys(MTLS_LIMITS).forEach(function(key) {
        if (files[key].size > MTLS_LIMITS[key]) {
            throw new Error(files[key].name + " is " + files[key].size +
                " B; the device region holds " + MTLS_LIMITS[key] + " B.");
        }
    });
    return {paths, files, fingerprint256: new crypto.X509Certificate(files.certificate.content).fingerprint256};
}

module.exports = {runOpenSSL, RESERVED_CERT_NAMES, MTLS_LIMITS, cleanPem, getCertificatePaths, readCertificateFiles, writePem, issueClientCertificate};
