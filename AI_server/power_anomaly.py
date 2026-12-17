import json
import os
import sys
import time

import numpy as np
import pandas as pd

from sklearn.ensemble import IsolationForest
from paho.mqtt import client as mqtt

from mqtt_security import CREDENTIAL_REJECTED, protect_payload, tls_context
from mqtt_cert_renewer import paho_reconnect, renewer_from_env

try:
    from dotenv import load_dotenv  # optional: python-dotenv
    load_dotenv()
except ImportError:
    pass

# Connection to mqttBroker/MqttBroker1885.js: MQTTS + mTLS with the ECDSA P-256
# certificate of CLIENT_ID (registered through the Broker Registry; topics from
# its broker ACL). Credentials of THIS service only, enrolled with
# tools/mqtt-enroll.js (the key is generated on this host).
BROKER = os.environ.get("MQTT_HOST", "localhost")
PORT = int(os.environ.get("MQTT_PORT", "1885"))
CLIENT_ID = os.environ.get("MQTT_CLIENT_ID", "iot_ai_control")
CREDENTIALS_DIR = os.environ.get("MQTT_CREDENTIALS_DIR",
                                 os.path.join(os.path.dirname(os.path.abspath(__file__)), "credentials", "mqtt"))
CA_CERT = os.environ.get("MQTT_TLS_CA") or os.environ.get("MQTT_CA_CERT") or os.path.join(CREDENTIALS_DIR, "ca.crt")
CLIENT_CERT = os.environ.get("MQTT_TLS_CERT") or os.environ.get("MQTT_CLIENT_CERT") or os.path.join(CREDENTIALS_DIR, "client.crt")
CLIENT_KEY = os.environ.get("MQTT_TLS_KEY") or os.environ.get("MQTT_CLIENT_KEY") or os.path.join(CREDENTIALS_DIR, "client.key")
TOPIC = os.environ.get("MQTT_SUBSCRIBE_TOPIC", "iot/power/machine1")
ALERT_TOPIC = os.environ.get("MQTT_ALERT_TOPIC", "iot/alert/machine1")

history=[]

model=IsolationForest(
    contamination=0.02,
    random_state=42
)

trained=False

def train():
    global trained

    if len(history)<200:
        return

    df=pd.DataFrame(history)

    X=df[[
        "current",
        "voltage",
        "power"
    ]]

    model.fit(X)
    trained=True

def detect(data):
    X=np.array([[
        data["current"],
        data["voltage"],
        data["power"]
    ]])

    result=model.predict(X)[0]

    return result==-1

def on_message(client,userdata,msg):

    try:
        data=json.loads(msg.payload)
        sample={key: float(data[key]) for key in ("current", "voltage", "power")}
    except (ValueError, KeyError, TypeError):
        print("Bo qua ban tin khong hop le tren", msg.topic)
        return

    history.append(sample)

    if len(history)>5000:
        history.pop(0)

    if not trained:
        train()
        return

    if detect(sample):
        print("BAT THUONG:",data)

        # timestamp/nonce (and the HMAC signature when configured) for the broker.
        client.publish(
            ALERT_TOPIC,
            protect_payload({
                "status":"abnormal",
                "power":sample["power"],
                "current":sample["current"]
            }, CLIENT_ID),
            qos=1
        )

# Signatures work with paho-mqtt 1.x and 2.x (2.x adds `properties`).
def on_connect(client, userdata, flags, rc, properties=None):
    code = getattr(rc, "value", rc)
    if code != 0:
        print("Ket noi MQTT bi tu choi, ma", code)
        if code in CREDENTIAL_REJECTED:
            # Retrying only adds failures for the broker's brute-force protection.
            print("Kiem tra mqtt_device_certs.json cho", CLIENT_ID, "- dung, khong thu lai.")
            client.disconnect()
        return
    print("Da ket noi", BROKER, PORT, "voi clientId", CLIENT_ID)
    client.subscribe(TOPIC, qos=1)

def on_subscribe(client, userdata, mid, granted, properties=None):
    for grant in granted:
        if getattr(grant, "value", grant) >= 128:
            print("Broker tu choi subscribe", TOPIC, "- clientId chua duoc phep trong mqtt_acl.json")

try:
    client=mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=CLIENT_ID)
except AttributeError:  # paho-mqtt 1.x
    client=mqtt.Client(client_id=CLIENT_ID)

try:
    client.tls_set_context(tls_context(CA_CERT, CLIENT_CERT, CLIENT_KEY))
except (FileNotFoundError, OSError) as error:
    sys.exit(f"Khong nap duoc chung chi MQTT: {error}")
if os.environ.get("MQTT_USERNAME"):
    # Only needed when the broker runs without mTLS (mqtt_users.json).
    client.username_pw_set(os.environ["MQTT_USERNAME"], os.environ.get("MQTT_PASSWORD"))

client.on_connect=on_connect
client.on_subscribe=on_subscribe
client.on_message=on_message

client.connect(BROKER,PORT)

# MQTT_RENEWAL_URL: renews this service's certificate (CLIENT_CERT / CLIENT_KEY in its
# own folder) before it expires and reconnects with it (mqtt_cert_renewer.py).
renewer = renewer_from_env(CLIENT_ID, CA_CERT, CLIENT_CERT, CLIENT_KEY,
                           paho_reconnect(client, lambda: tls_context(CA_CERT, CLIENT_CERT, CLIENT_KEY)))
if renewer:
    client.loop_start()
    renewer.start()
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        renewer.stop()
        client.loop_stop()
else:
    client.loop_forever()
