'use strict';

/**
 * Provisioning hooks of kind "device": the mqtt_microservice record of the
 * device follows the provisioning state.
 *   beforeActivate  inserts it hidden (deleteflag = 1) before the broker step,
 *                   once (the row keeps mqtt_microservice_id for resumes)
 *   afterActivate   shows it (deleteflag = 0) once the broker confirmed
 *   onFailed        a final failure leaves it hidden
 * Business data comes from the row's metadata_json; the device password from
 * the sealed secrets (mqttPass).
 */
const HIDDEN = 1;
const VISIBLE = 0;

function createDeviceHooks(knex) {
  return {
    async beforeActivate(row, secrets) {
      if (row.mqtt_microservice_id) return null;
      const meta = JSON.parse(row.metadata_json || '{}');
      const visible = await knex('mqtt_microservice').where({ mqtt_id: row.client_id, deleteflag: VISIBLE }).first();
      if (visible) {
        throw Object.assign(new Error('An active MQTT record already exists for ' + row.client_id + '.'), { status: 409, code: 'already_registered', retryable: false });
      }
      const now = knex.fn.now();
      const ids = await knex('mqtt_microservice').insert({
        content: meta.content || '',
        mqtt_pub: meta.mqtt_pub || '',
        mqtt_sub: meta.mqtt_sub || '',
        mqtt_user: meta.mqtt_user || '',
        mqtt_pass: secrets.mqttPass || '',
        mqtt_id: row.client_id,
        created_at: now,
        updated_at: now,
        id_created: meta.users_id || null,
        id_updated: meta.users_id || null,
        deleteflag: HIDDEN,
      });
      return { mqtt_microservice_id: Array.isArray(ids) ? ids[0] : ids };
    },
    async afterActivate(row) {
      if (!row.mqtt_microservice_id) return;
      await knex('mqtt_microservice').where({ mqtt_microservice_id: row.mqtt_microservice_id, deleteflag: HIDDEN }).update({ deleteflag: VISIBLE, updated_at: knex.fn.now() });
    },
    async onFailed() {
      // Nothing to do: the record stays hidden (deleteflag = 1).
    },
  };
}

module.exports = { createDeviceHooks };
