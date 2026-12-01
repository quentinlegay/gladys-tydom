import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { TydomBridge } from '../src/tydom/bridge.js';
import { normalizeConfig } from '../src/config.js';
import { COVER_STATE } from '../src/tydom/mapping.js';
import { SCENE_ACTIONS, SCENE_TRIGGERS, registerScenes } from '../src/scenes.js';
import { coverBatteryConfig, coverConfig } from './fixtures/discovery.js';

function createFakeMqtt() {
  const client = new EventEmitter();
  client.connected = true;
  client.publications = [];
  client.subscribe = (_topics, _opts, cb) => cb?.(null);
  client.publish = (topic, payload, _opts, cb) => {
    client.publications.push({ topic, payload });
    cb?.(null);
  };
  client.end = () => {};
  client.receive = (topic, payload) =>
    client.emit(
      'message',
      topic,
      Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
    );
  return client;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

async function setup() {
  const client = createFakeMqtt();
  const discovery = createFakeGladys();
  const probe = new TydomBridge(discovery, { debounceMs: 0, connect: () => client });
  probe.start(normalizeConfig({ mqtt_host: 'h' }));
  for (const f of [coverConfig, coverBatteryConfig]) client.receive(f.topic, f.payload);
  await flush();
  const devices = probe.buildDevices().map((d) => ({ ...d, name: `${d.name} (Gladys)` }));
  probe.stop();

  const gladys = createFakeGladys({ devices });
  const bridge = new TydomBridge(gladys, { debounceMs: 0, connect: () => client });
  bridge.start(normalizeConfig({ mqtt_host: 'h' }));
  for (const f of [coverConfig, coverBatteryConfig]) client.receive(f.topic, f.payload);
  await flush();
  const scenes = registerScenes(gladys, bridge);
  await gladys.connect();
  return { gladys, client, bridge, scenes, devices };
}

const batteryFeature = (devices) =>
  devices
    .flatMap((d) => d.features.map((f) => ({ d, f })))
    .find(({ f }) => f.category === 'battery-low' || f.category === 'battery');

test('connection_lost and connection_restored fire once per outage', async () => {
  const { gladys, bridge } = await setup();
  bridge.emit('connected');
  bridge.emit('disconnected', 'offline');
  bridge.emit('disconnected', 'offline');
  bridge.emit('connected');
  await flush();
  const events = gladys.fake.sceneEvents.map((e) => e.body?.key ?? e.key);
  assert.deepEqual(events, [SCENE_TRIGGERS.CONNECTION_LOST, SCENE_TRIGGERS.CONNECTION_RESTORED]);
});

test('battery_low fires on the transition to low, never on the first replay', async () => {
  const { gladys, bridge, devices } = await setup();
  const found = batteryFeature(devices);
  assert.ok(found, 'the fixtures carry a battery feature');
  const feature = { externalId: found.f.external_id, feature: found.f };
  bridge.recordValue(feature, 80);
  bridge.recordValue(feature, 10);
  bridge.recordValue(feature, 5);
  await flush();
  const events = gladys.fake.sceneEvents;
  assert.equal(events.length, 1);
  const body = events[0].body ?? events[0];
  assert.equal(body.key, SCENE_TRIGGERS.BATTERY_LOW);
  assert.equal(body.data.device, found.d.external_id);
  assert.equal(body.data.device_name, found.d.name);
  assert.equal(body.data.level, 10);
});

test('resync scene action asks tydom2mqtt to republish', async () => {
  const { gladys, client } = await setup();
  const ack = await gladys.fake.sceneAction(SCENE_ACTIONS.RESYNC, {});
  assert.equal(ack.success, true);
  assert.ok(ack.data.outputs.devices >= 1);
  assert.ok(client.publications.length >= 1);
  client.connected = false;
  const failed = await gladys.fake.sceneAction(SCENE_ACTIONS.RESYNC, {});
  assert.equal(failed.success, false);
});

test('shutter_order scene action drives a shutter', async () => {
  const { gladys, client, devices } = await setup();
  const shutter = devices.find((d) => d.features.some((f) => f.category === 'shutter'));
  const ack = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTER_ORDER, {
    shutter: shutter.external_id,
    order: 'close',
  });
  assert.equal(ack.success, true);
  assert.deepEqual(ack.data.outputs, { order: 'close' });
  assert.ok(client.publications.length >= 1);
  assert.equal(COVER_STATE.CLOSE !== undefined, true);

  const bad = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTER_ORDER, {
    shutter: shutter.external_id,
    order: 'position',
  });
  assert.equal(bad.success, false);
  const unknown = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTER_ORDER, {
    shutter: 'nope',
    order: 'open',
  });
  assert.equal(unknown.success, false);
});
