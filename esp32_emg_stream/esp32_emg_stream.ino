// ESP32-S3 EMG streamer
// Reads GPIO4 at a fixed rate and sends the raw 12-bit values over USB,
// one number per line. Works with emg-posture/index.html.
//
// Arduino IDE settings (native USB port):
//   Board           = "ESP32S3 Dev Module"
//   USB CDC On Boot = "Enabled"
// Baud is ignored on native USB, but leave the website at 921600.

// Stop the build if the output would go to the other port and the web page would see nothing.
// (If you really use the board's UART/COM connector instead, delete these three lines.)
#if !ARDUINO_USB_CDC_ON_BOOT
#error "Set Tools > USB CDC On Boot > Enabled, then upload again."
#endif

const int      EMG_PIN   = 4;        // GPIO4 = ADC1_CH3
const uint32_t FS        = 2000;     // sample rate in Hz (must match "Sample rate" on the website)
const uint32_t PERIOD_US = 1000000UL / FS;
const int      BATCH     = 20;       // samples per Serial.write (fewer USB calls = steadier timing)

char     buf[BATCH * 6 + 8];
int      bufLen = 0;
int      count  = 0;
uint32_t nextUs;

void setup() {
  Serial.begin(921600);
  analogReadResolution(12);                       // 0..4095
  analogRead(EMG_PIN);                            // first read sets the pin up as an analog input...
  analogSetPinAttenuation(EMG_PIN, ADC_11db);     // ...so its range can be set (~0..3.1 V)
  nextUs = micros();
}

void loop() {
  // wait for next sample tick (busy-wait gives much less jitter than delay())
  while ((int32_t)(micros() - nextUs) < 0) { }
  nextUs += PERIOD_US;

  // if we fell far behind (e.g. USB stalled), resync instead of bursting
  if ((int32_t)(micros() - nextUs) > (int32_t)(10 * PERIOD_US)) nextUs = micros() + PERIOD_US;

  int v = analogRead(EMG_PIN);
  bufLen += snprintf(buf + bufLen, sizeof(buf) - bufLen, "%d\n", v);

  if (++count >= BATCH) {
    Serial.write((const uint8_t*)buf, bufLen);
    bufLen = 0;
    count  = 0;
  }
}
