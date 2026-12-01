// -----------------------------------------------------------------------------
// Consistency checks between `gladys-assistant-integration.json` and the code.
// The manifest is validated by the store indexer, but nothing there can know
// which handlers the code actually registers — these tests keep both in sync.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.js';
import { CONTAINER_NAME, buildContainerEnv } from '../src/container.js';
import { WIDGET_KEYS } from '../src/widgets.js';
import { SCENE_ACTIONS, SCENE_TRIGGERS } from '../src/scenes.js';

const manifest = JSON.parse(
  await readFile(new URL('../gladys-assistant-integration.json', import.meta.url), 'utf8'),
);

// Actions registered in index.js.
const HANDLED_ACTIONS = ['resync'];

test('every manifest action has a registered handler', () => {
  const handled = new Set(HANDLED_ACTIONS);
  for (const action of manifest.actions ?? []) {
    assert.ok(handled.has(action.key), `manifest action "${action.key}" has no handler`);
  }
});

test('every manifest widget has its handlers, and the core knows widgets', () => {
  const declared = (manifest.widgets ?? []).map((w) => w.key).sort();
  assert.deepEqual(declared, Object.values(WIDGET_KEYS).sort());
  // Dashboard widgets of external integrations ship with Gladys 5.1.0: older
  // cores reject the unknown `widgets` manifest field.
  const [, major, minor] = manifest.gladys_version.match(/>=\s*(\d+)\.(\d+)\.\d+/).map(Number);
  assert.ok(major > 5 || (major === 5 && minor >= 1), 'widgets require gladys_version >= 5.1.0');
  for (const widget of manifest.widgets) {
    for (const label of Object.values(widget.label)) {
      assert.ok(label.length >= 3 && label.length <= 30, `widget label "${label}" is 3-30 chars`);
    }
    for (const field of widget.settings ?? []) {
      assert.ok(['string', 'number', 'boolean', 'select', 'multi_select'].includes(field.type));
    }
  }
});

test('catalog keywords: 1-10 search terms of 2-30 chars, Gladys >= 5.3.0', () => {
  // Never displayed, only matched by the store search. Older cores reject the
  // unknown field: the store refuses a manifest whose floor is below 5.3.0.
  const { keywords } = manifest;
  assert.ok(Array.isArray(keywords) && keywords.length >= 1 && keywords.length <= 10);
  for (const keyword of keywords) {
    assert.ok(keyword.length >= 2 && keyword.length <= 30, `keyword "${keyword}" is 2-30 chars`);
  }
  assert.equal(new Set(keywords).size, keywords.length, 'no duplicate keyword');
  const [, major, minor] = manifest.gladys_version.match(/>=\s*(\d+)\.(\d+)\.\d+/).map(Number);
  assert.ok(major > 5 || (major === 5 && minor >= 3), 'keywords require gladys_version >= 5.3.0');
});

test('declaring catalog categories requires Gladys >= 4.86.0', () => {
  // The store vocabulary itself is checked by the store validator (unknown
  // keys are dropped with a warning there) — what this test pins is the
  // coupling rule: older cores reject any unknown manifest field, so a
  // manifest declaring `categories` must not claim compatibility below the
  // first release that accepts it.
  assert.ok(manifest.categories.length >= 1 && manifest.categories.length <= 3);
  const minVersion = manifest.gladys_version.match(/>=\s*(\d+)\.(\d+)\.\d+/);
  assert.ok(minVersion, 'gladys_version must declare a minimum version');
  const [, major, minor] = minVersion.map(Number);
  assert.ok(
    major > 4 || (major === 4 && minor >= 86),
    `categories requires gladys_version >= 4.86.0, got "${manifest.gladys_version}"`,
  );
});

test('config_schema defaults stay consistent with DEFAULT_CONFIG', () => {
  for (const field of manifest.config_schema) {
    if (field.default !== undefined) {
      assert.equal(
        DEFAULT_CONFIG[field.key],
        field.default,
        `DEFAULT_CONFIG.${field.key} must match the manifest default`,
      );
    }
  }
});

test('section fields are purely presentational', () => {
  const sections = manifest.config_schema.filter((f) => f.type === 'section');
  assert.ok(sections.length > 0, 'the manifest declares at least one section block');
  for (const section of sections) {
    // A section stores NO value: declaring `required`, `default` or
    // `placeholder` on it rejects the manifest, and its key must never leak
    // into the config the code manipulates.
    assert.equal(section.required, undefined, `section "${section.key}" must not be required`);
    assert.equal(section.default, undefined, `section "${section.key}" must not have a default`);
    assert.equal(
      section.placeholder,
      undefined,
      `section "${section.key}" must not have a placeholder`,
    );
    assert.ok(section.label?.en, `section "${section.key}" needs an English label`);
    assert.ok(
      !(section.key in DEFAULT_CONFIG),
      `section "${section.key}" stores no value and must not appear in DEFAULT_CONFIG`,
    );
    for (const link of section.links ?? []) {
      assert.match(link.url, /^https:\/\//, 'section links must be https');
    }
  }
});

test('every config key except sections has a default in DEFAULT_CONFIG', () => {
  for (const field of manifest.config_schema.filter((f) => f.type !== 'section')) {
    assert.ok(field.key in DEFAULT_CONFIG, `DEFAULT_CONFIG.${field.key} is missing`);
  }
});

test('passwords are declared as secrets', () => {
  for (const field of manifest.config_schema.filter((f) => /password/.test(f.key))) {
    assert.equal(field.type, 'secret', `${field.key} must be a secret field`);
  }
});

test('the tydom2mqtt sub-container is declared, pinned and started by the code', () => {
  const container = manifest.containers.find((c) => c.name === CONTAINER_NAME);
  assert.ok(container, `the manifest declares the "${CONTAINER_NAME}" sub-container`);
  assert.match(container.docker_image, /^ghcr\.io\/tydom2mqtt\/tydom2mqtt:\d+\.\d+\.\d+$/);
  // Credentials only exist at runtime: nothing starts before startContainer.
  assert.equal(container.start, 'manual');
  assert.equal(container.env, undefined, 'the public manifest never carries credentials');
});

test('the sub-container env never carries Gladys reserved keys', () => {
  const env = buildContainerEnv(
    normalizeConfig({ tydom_mac: 'm', tydom_password: 'p', mqtt_host: 'h', mqtt_user: 'u' }),
  );
  for (const key of Object.keys(env)) {
    assert.ok(!key.startsWith('GLADYS_'), `${key} is reserved`);
  }
});

test('scene triggers and actions are declared, translated and handled', () => {
  assert.deepEqual(
    manifest.scene_triggers.map((t) => t.key).sort(),
    Object.values(SCENE_TRIGGERS).sort(),
  );
  assert.deepEqual(
    manifest.scene_actions.map((a) => a.key).sort(),
    Object.values(SCENE_ACTIONS).sort(),
  );
  const texts = [];
  const collect = (value) => {
    if (value && typeof value === 'object') {
      if ('en' in value && typeof value.en === 'string') texts.push(value);
      else Object.values(value).forEach(collect);
    }
  };
  collect(manifest.scene_triggers);
  collect(manifest.scene_actions);
  for (const text of texts) {
    for (const lang of ['en', 'fr', 'de', 'es']) {
      assert.ok(text[lang], `missing "${lang}" in ${JSON.stringify(text)}`);
    }
  }
  assert.ok(manifest.scene_triggers.every((t) => (t.variables ?? []).length || !t.fields));
  assert.deepEqual(manifest.transports.sort(), ['cloud', 'local']);
  assert.equal(manifest.countries, undefined);
});
