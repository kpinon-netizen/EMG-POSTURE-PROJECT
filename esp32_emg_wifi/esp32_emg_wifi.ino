// ESP32-S3 EMG streamer over Wi-Fi (MQTT) and USB
// Reads GPIO4 at 2,000 samples per second (12 bits). Sends the readings
//   - over Wi-Fi to an MQTT broker, in batches of 200 samples (10 messages a second), and
//   - over USB, one number per line, so the wired connection keeps working.
//
// Arduino IDE settings (native USB port):
//   Board           = "ESP32S3 Dev Module"
//   USB CDC On Boot = "Enabled"
// No extra libraries: Wi-Fi and MQTT come with the ESP32 board package (3.x or newer).
//
// The Wi-Fi name and password are NOT written in this file. After uploading, open the website,
// click Connect ESP32, then use the Wi-Fi menu to send them to the board. The board remembers them.
// The ESP32-S3 only joins 2.4 GHz networks, with a normal password (not a username + password login).
//
// Safety: with electrodes on a person, power the board from a battery (a USB power bank).

#if !ARDUINO_USB_CDC_ON_BOOT
#error "Set Tools > USB CDC On Boot > Enabled, then upload again."
#endif

#include <WiFi.h>
#include <Preferences.h>
#include "mqtt_client.h"
#include "esp_crt_bundle.h"

const int      EMG_PIN = 4;     // GPIO4 = ADC1_CH3. Wi-Fi blocks ADC2, so keep an ADC1 pin (GPIO1-10).
const uint32_t FS      = 2000;  // sample rate in Hz (must match "Sample rate" on the website)

// Same service the website uses (it connects with wss://broker.emqx.io:8084/mqtt). This is the encrypted port.
const char* BROKER_URI = "mqtts://broker.emqx.io:8883";

const int WIFI_BATCH = 200;     // samples in one MQTT message (0.1 s)
const int USB_BATCH  = 20;      // samples in one USB write

// ---- message layout (little-endian): the website reads exactly this ----
struct __attribute__((packed)) Packet {
  uint8_t  magic;               // 0xE5
  uint8_t  version;             // 1
  uint16_t fs;                  // samples per second
  uint32_t seq;                 // counts messages, so the website can see if one was lost
  uint16_t sample[WIFI_BATCH];  // 12-bit readings, 0..4095
};

Preferences prefs;
String ssid, password, code;
esp_mqtt_client_handle_t mqtt = nullptr;
volatile bool mqttUp = false;
String topicData, topicStatus, clientId;

QueueHandle_t samples;          // readings waiting to be sent (room for 2 seconds)
volatile uint32_t dropped = 0;
TaskHandle_t sampler = nullptr;
hw_timer_t* timer = nullptr;

Packet packet;
int packetCount = 0;
uint32_t seq = 0;
char usbBuf[USB_BATCH * 6 + 8];
int usbLen = 0, usbCount = 0;
String command;

void IRAM_ATTR onTimer() {      // fires every 500 microseconds
  BaseType_t woken = pdFALSE;
  vTaskNotifyGiveFromISR(sampler, &woken);
  if (woken) portYIELD_FROM_ISR();
}

// Reading the pin has its own high-priority task, so sending data never delays a sample.
void sampleTask(void*) {
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    uint16_t v = analogRead(EMG_PIN);
    if (xQueueSend(samples, &v, 0) != pdTRUE) dropped = dropped + 1;
  }
}

void report() {                 // lines starting with #EMG are messages for the website, not readings
  Serial.printf("#EMG wifi=%s mqtt=%s code=%s dropped=%lu%s%s\n",
                ssid.isEmpty() ? "not-set-up" : (WiFi.status() == WL_CONNECTED ? "connected" : "connecting"),
                mqttUp ? "connected" : "off",
                code.isEmpty() ? "-" : code.c_str(), (unsigned long)dropped,
                WiFi.status() == WL_CONNECTED ? " ip=" : "",
                WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString().c_str() : "");
}

void onMqtt(void*, esp_event_base_t, int32_t id, void*) {
  if (id == MQTT_EVENT_CONNECTED) {
    mqttUp = true;
    esp_mqtt_client_publish(mqtt, topicStatus.c_str(), "online", 0, 1, 1);
    report();
  } else if (id == MQTT_EVENT_DISCONNECTED) {
    mqttUp = false;             // the library reconnects by itself
  }
}

void stopMqtt() {
  if (!mqtt) return;
  esp_mqtt_client_stop(mqtt);
  esp_mqtt_client_destroy(mqtt);
  mqtt = nullptr;
  mqttUp = false;
}

void startMqtt() {
  topicData = "emgposture/v1/device/" + code + "/emg";
  topicStatus = "emgposture/v1/device/" + code + "/status";
  uint64_t mac = ESP.getEfuseMac();
  clientId = "emgdev_" + String((uint32_t)(mac >> 16), HEX) + String((uint16_t)mac, HEX);
  esp_mqtt_client_config_t cfg = {};
  cfg.broker.address.uri = BROKER_URI;
  cfg.broker.verification.crt_bundle_attach = esp_crt_bundle_attach;  // check the broker's certificate
  cfg.credentials.client_id = clientId.c_str();
  cfg.session.keepalive = 20;
  cfg.session.last_will.topic = topicStatus.c_str();                  // sent by the broker if the board vanishes
  cfg.session.last_will.msg = "offline";
  cfg.session.last_will.qos = 1;
  cfg.session.last_will.retain = 1;
  mqtt = esp_mqtt_client_init(&cfg);
  esp_mqtt_client_register_event(mqtt, (esp_mqtt_event_id_t)ESP_EVENT_ANY_ID, onMqtt, nullptr);
  esp_mqtt_client_start(mqtt);
}

void startWifi() {
  stopMqtt();
  WiFi.disconnect(true);
  if (ssid.isEmpty()) return;
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);         // power saving would delay the data
  WiFi.setAutoReconnect(true);
  WiFi.begin(ssid.c_str(), password.isEmpty() ? nullptr : password.c_str());
}

bool goodCode(const String& c) {
  if (c.length() < 8 || c.length() > 40) return false;
  for (char ch : c) if (!isalnum((unsigned char)ch) && ch != '-' && ch != '_') return false;
  return true;
}

// Commands from the website, one per line, parts separated by tabs:
//   EMGCFG <tab> network <tab> password <tab> device code
//   EMGSTATUS
//   EMGFORGET
void handleCommand(const String& line) {
  if (line == "EMGSTATUS") { report(); return; }
  if (line == "EMGFORGET") {
    prefs.clear(); ssid = ""; password = ""; code = "";
    startWifi(); report(); return;
  }
  if (!line.startsWith("EMGCFG\t")) return;
  int a = line.indexOf('\t'), b = line.indexOf('\t', a + 1), c = line.indexOf('\t', b + 1);
  if (b < 0 || c < 0) { Serial.println("#EMG error=bad-setup-message"); return; }
  String newSsid = line.substring(a + 1, b), newPass = line.substring(b + 1, c), newCode = line.substring(c + 1);
  if (newSsid.isEmpty() || newSsid.length() > 32 || newPass.length() > 63 || !goodCode(newCode)) {
    Serial.println("#EMG error=check-network-name-password-and-code");
    return;
  }
  ssid = newSsid; password = newPass; code = newCode;
  prefs.putString("ssid", ssid); prefs.putString("pass", password); prefs.putString("code", code);
  Serial.println("#EMG saved");
  startWifi();
}

void readCommands() {
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n') { command.trim(); if (command.length()) handleCommand(command); command = ""; }
    else if (ch != '\r' && command.length() < 200) command += ch;
  }
}

void setup() {
  Serial.begin(921600);
  Serial.setTxTimeoutMs(0);     // never wait for USB when nothing is plugged in
  analogReadResolution(12);                       // 0..4095
  analogRead(EMG_PIN);                            // first read sets the pin up as an analog input...
  analogSetPinAttenuation(EMG_PIN, ADC_11db);     // ...so its range can be set (~0..3.1 V)

  prefs.begin("emg", false);
  ssid = prefs.getString("ssid", "");
  password = prefs.getString("pass", "");
  code = prefs.getString("code", "");

  packet.magic = 0xE5; packet.version = 1; packet.fs = FS;
  samples = xQueueCreate(FS * 2, sizeof(uint16_t));
  xTaskCreatePinnedToCore(sampleTask, "emg", 4096, nullptr, configMAX_PRIORITIES - 2, &sampler, 1);
  timer = timerBegin(1000000);                    // counts microseconds
  timerAttachInterrupt(timer, &onTimer);
  timerAlarm(timer, 1000000UL / FS, true, 0);
  startWifi();
}

void loop() {
  readCommands();

  if (!mqtt && !ssid.isEmpty() && WiFi.status() == WL_CONNECTED) startMqtt();

  static uint32_t lastReport = 0;
  if (millis() - lastReport > 3000) { lastReport = millis(); if (!ssid.isEmpty()) report(); }

  uint16_t v;
  if (xQueueReceive(samples, &v, pdMS_TO_TICKS(5)) != pdTRUE) return;

  // USB: skip a whole batch rather than send half a line when the computer isn't listening
  usbLen += snprintf(usbBuf + usbLen, sizeof(usbBuf) - usbLen, "%u\n", v);
  if (++usbCount >= USB_BATCH) {
    if (Serial.availableForWrite() >= usbLen) Serial.write((const uint8_t*)usbBuf, usbLen);
    usbLen = 0; usbCount = 0;
  }

  // Wi-Fi: queue a message without waiting; if the network is stuck, old data is skipped, not piled up
  packet.sample[packetCount] = v;
  if (++packetCount >= WIFI_BATCH) {
    packet.seq = seq++;
    if (mqttUp && esp_mqtt_client_get_outbox_size(mqtt) < 8 * (int)sizeof(Packet))
      esp_mqtt_client_enqueue(mqtt, topicData.c_str(), (const char*)&packet, sizeof(Packet), 0, 0, true);
    packetCount = 0;
  }
}
