// -----------------------------------------------------------------------------
// Entry point of the Tydom integration for Gladys.
//
//   Tydom gateway <──> tydom2mqtt (sub-container) <──> MQTT broker <──> this
//
// This file only wires the SDK to:
//   - src/container.js : starts tydom2mqtt with the user configuration;
//   - src/tydom/       : reads tydom2mqtt's MQTT discovery and states, sends
//                        the Gladys commands back.
//
// Environment variables provided by the Gladys supervisor to the container:
//   - GLADYS_HOST_API_URL         (host API URL)
//   - GLADYS_INTEGRATION_TOKEN    (integration-scoped JWT)
//   - GLADYS_INTEGRATION_SELECTOR (integration identifier)
// The SDK reads them automatically: `new GladysIntegration()` is enough.
// -----------------------------------------------------------------------------

import { GladysIntegration, logger } from '@gladysassistant/integration-sdk';
import { missingConfig, normalizeConfig, tydomTransport } from './src/config.js';
import { CONTAINER_NAME, applyContainer } from './src/container.js';
import { TydomBridge } from './src/tydom/bridge.js';
import { TydomWatchdog } from './src/tydom/watchdog.js';
import { registerScenes } from './src/scenes.js';
import { registerWidgets } from './src/widgets.js';

const gladys = new GladysIntegration();
const bridge = new TydomBridge(gladys);
// Restarts tydom2mqtt when it stays connected to MQTT but lost the gateway.
const watchdog = new TydomWatchdog({
  bridge,
  probe: () => bridge.requestResync(),
  restart: () => gladys.restartContainer(CONTAINER_NAME),
});

// Current configuration (hot-reloaded via onConfigUpdated).
let config = normalizeConfig();

// --- Discovery: Gladys asks for the list of devices --------------------------
gladys.onScanRequest(async () => {
  logger.info('onScanRequest -> publishing the Tydom devices');
  // Ask tydom2mqtt for a fresh export too: new devices show up a few seconds
  // later through the 'devices' event below.
  await bridge.requestResync().catch((err) => logger.warn(`Resync not sent: ${err.message}`));
  const devices = bridge.buildDevices();
  await gladys.publishDiscoveredDevices(devices);
  await publishTransports(devices).catch((err) => logger.warn(`Transports: ${err.message}`));
});

bridge.on('devices', (devices) => {
  logger.info(`${devices.length} Tydom device(s) announced by tydom2mqtt`);
  gladys
    .publishDiscoveredDevices(devices)
    .then(() => publishTransports(devices))
    .catch((err) => logger.error('publishDiscoveredDevices failed', err));
});

// --- Command: the user acts on a controllable feature ------------------------
gladys.onSetValue(async (device, feature, value) => {
  logger.info(`onSetValue <- ${feature.external_id} = ${value}`);
  await bridge.setValue(feature.external_id, value);
});

// --- Manifest action: "Resynchronize Tydom devices" --------------------------
gladys.onAction('resync', async () => {
  if (!bridge.connected) {
    return {
      en: 'The MQTT broker is not connected: check the configuration.',
      fr: "Le broker MQTT n'est pas connecté : vérifiez la configuration.",
      de: 'Der MQTT-Broker ist nicht verbunden: Überprüfen Sie die Konfiguration.',
      es: 'El broker MQTT no está conectado: revisa la configuración.',
    };
  }
  await bridge.requestResync();
  return {
    en: 'Resynchronization requested: devices will update in a few seconds.',
    fr: 'Resynchronisation demandée : les appareils seront mis à jour dans quelques secondes.',
    de: 'Neusynchronisierung angefordert: Die Geräte werden in einigen Sekunden aktualisiert.',
    es: 'Resincronización solicitada: los dispositivos se actualizarán en unos segundos.',
  };
});

// --- Dashboard widgets (manifest `widgets`) ----------------------------------
const widgets = registerWidgets(gladys, bridge);

// --- Scene triggers and actions (manifest `scene_triggers`, `scene_actions`) -
const scenes = registerScenes(gladys, bridge, { watchdog });

// --- Transport badge: local network or Delta Dore cloud ----------------------
// GLADYS_PREFER_LOCAL picks the local address when one is configured (see
// tydomHost); the badge shows the channel really in use.
async function publishTransports(devices) {
  if (!devices.length) return;
  const transport = tydomTransport(config);
  await gladys.publishTransports(devices.map((d) => ({ external_id: d.external_id, transport })));
}

// --- Connection status, shown in the Configuration screen --------------------
bridge.on('connected', () => {
  gladys.setConnectionStatus(true).catch(() => {});
});
bridge.on('disconnected', (reason) => {
  gladys
    .setConnectionStatus(false, {
      en: `MQTT broker unreachable (${reason}).`,
      fr: `Broker MQTT injoignable (${reason}).`,
      de: `MQTT-Broker nicht erreichbar (${reason}).`,
      es: `Broker MQTT inaccesible (${reason}).`,
    })
    .catch(() => {});
});

// --- (Re)apply the configuration ---------------------------------------------
async function applyConfig() {
  const missing = missingConfig(config);
  if (missing) {
    logger.warn(`Incomplete configuration: ${missing.en}`);
    watchdog.stop();
    bridge.stop();
    await gladys.setConnectionStatus(false, missing);
    return;
  }
  try {
    await applyContainer(gladys, config);
  } catch (err) {
    logger.error('Failed to start tydom2mqtt', err);
    await gladys.setConnectionStatus(false, {
      en: 'tydom2mqtt could not be started, check the integration logs.',
      fr: "tydom2mqtt n'a pas pu être démarré, consultez les logs de l'intégration.",
      de: 'tydom2mqtt konnte nicht gestartet werden, prüfen Sie die Logs der Integration.',
      es: 'No se pudo iniciar tydom2mqtt, consulta los registros de la integración.',
    });
    return;
  }
  bridge.start(config);
  publishTransports(bridge.buildDevices()).catch(() => {});
  // tydom2mqtt run outside Gladys is not ours to restart.
  if (config.manage_container) watchdog.start();
  else watchdog.stop();
}

gladys.onConfigUpdated(async (newConfig) => {
  logger.info('onConfigUpdated -> new configuration received');
  config = normalizeConfig(newConfig);
  await applyConfig();
});

// --- Connection lifecycle ----------------------------------------------------
// The SDK logs the WebSocket lifecycle itself (under the `gladys-sdk` name).
let initialized = false;
gladys.on('connected', async () => {
  // Reconnection to Gladys: tydom2mqtt and the broker connection are still up.
  if (initialized) return;
  try {
    config = normalizeConfig(await gladys.getConfig());
    await applyConfig();
    initialized = true;
  } catch (err) {
    logger.error('Post-connection initialization failed', err);
    await gladys
      .setConnectionStatus(false, {
        en: 'Initialization failed, check the integration logs.',
        fr: "L'initialisation a échoué, consultez les logs de l'intégration.",
        de: 'Die Initialisierung ist fehlgeschlagen, prüfen Sie die Logs der Integration.',
        es: 'La inicialización ha fallado, consulta los registros de la integración.',
      })
      .catch(() => {});
  }
});

// --- Graceful shutdown -------------------------------------------------------
// tydom2mqtt is left running: the supervisor owns the sub-container lifecycle,
// and it keeps the Tydom states flowing to the broker during a restart.
gladys.handleShutdown((signal) => {
  logger.info(`Received ${signal} -> graceful shutdown`);
  widgets.stop();
  scenes.stop();
  watchdog.stop();
  bridge.stop();
});

// --- Startup -----------------------------------------------------------------
logger.info('Starting the Tydom integration...');
gladys.connect().catch((err) => {
  logger.error('Initial connection failed', err);
  process.exit(1);
});
