// terazi_r4.ino — Arduino UNO R4 WiFi için.
// Telefondan/tabletten Bluetooth (BLE) ile gelen komutları alır ve CAS CL5200 teraziye
// PS/2 klavye gibi tuş basar.
//
// Bağlantı (lehimsiz şemadaki gibi):
//   PS/2 tel 1 (Veri)   -> D2
//   PS/2 tel 5 (Saat)   -> D3
//   PS/2 tel 3 (Toprak) -> GND
//   PS/2 tel 4 (+5 V)   -> BOŞ (bantlı). Kart gücünü USB-C'den alır.
//
// Gerekli kütüphane: ArduinoBLE (Arduino IDE > Kütüphane Yöneticisi'nden kurun).
//
// Komutlar (her satır '\n' ile biter, boşlukla ayrılmış adımlar sırayla yapılır):
//   D0012    üst sıradaki rakam tuşlarıyla 0 0 1 2 yazar
//   N0012    sağdaki tuş takımının rakamlarıyla yazar
//   KRIGHT   adı verilen tuşa basar (RIGHT, LEFT, UP, DOWN, ENTER, KPENTER, ESC, BKSP, TAB,
//            SPACE, NUMLOCK, HOME, END, PGUP, PGDN, INSERT, DELETE, F1..F12, KPPLUS, KPMINUS,
//            KPSTAR, KPSLASH, KPDOT, MINUS, EQUAL, COMMA, PERIOD, SLASH, SEMICOLON, QUOTE,
//            LBRACKET, RBRACKET, BACKSLASH, GRAVE, INTL, CAPS, SCROLL, APPS, LGUI, LSHIFT, LCTRL,
//            LALT ya da tek harf A..Z). Birlikte basmak için: KSHIFT+P, KCTRL+P, KALT+P
//   X4E      ham PS/2 kodunu (onaltılık) basar; XE07D gibi E0 ile başlayan genişletilmiş kod da olur
//   W500     500 ms bekler
// Örnek: "D0012 KRIGHT"  ->  0012 yazar, sağ ok tuşuna basar.
// Yanıt: "OK" ya da "ERR <neden>".

#include <ArduinoBLE.h>

const int PS2_DATA = 2;
const int PS2_CLK = 3;

// PS/2 zamanlamaları (mikrosaniye). Saat yaklaşık 11 kHz olur.
const int CLK_HALF = 20;
const int CLK_FULL = 40;
const int BYTE_WAIT = 1000;
const int KEY_HOLD_MS = 40;   // tuş basılı kalma süresi
const int KEY_GAP_MS = 60;    // iki tuş arası

BLEService nus("6E400001-B5A3-F393-E0A9-E50E24DCCA9E");
BLECharacteristic rxChar("6E400002-B5A3-F393-E0A9-E50E24DCCA9E", BLEWrite | BLEWriteWithoutResponse, 64);
BLECharacteristic txChar("6E400003-B5A3-F393-E0A9-E50E24DCCA9E", BLENotify, 64);

char lineBuf[128];
int lineLen = 0;
char pending[128];
volatile bool hasPending = false;
unsigned char leds = 0;

// ---------- PS/2 hattı ----------
// Hat "açık kollektör" çalışır: ya 0'a çekilir ya da serbest bırakılır (terazinin direnci 5 V'a çeker).
inline void lineLow(int pin) {
  digitalWrite(pin, LOW);
  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
}
inline void lineRelease(int pin) {
  pinMode(pin, INPUT_PULLUP);
}

void clockPulse() {
  delayMicroseconds(CLK_HALF);
  lineLow(PS2_CLK);
  delayMicroseconds(CLK_FULL);
  lineRelease(PS2_CLK);
  delayMicroseconds(CLK_HALF);
}

// Teraziye bir bayt gönderir. 0: tamam, negatif: hat meşgul ya da terazi kesti.
int ps2Write(unsigned char data) {
  delayMicroseconds(BYTE_WAIT);
  if (digitalRead(PS2_CLK) == LOW) return -1;   // terazi hattı tutuyor
  if (digitalRead(PS2_DATA) == LOW) return -2;  // terazi bir şey göndermek istiyor
  unsigned char parity = 1;
  lineLow(PS2_DATA);                             // başlangıç biti
  clockPulse();
  for (int i = 0; i < 8; i++) {
    if (data & 0x01) lineRelease(PS2_DATA); else lineLow(PS2_DATA);
    clockPulse();
    if (digitalRead(PS2_CLK) == LOW) { lineRelease(PS2_DATA); return -3; }
    parity ^= (data & 0x01);
    data >>= 1;
  }
  if (parity) lineRelease(PS2_DATA); else lineLow(PS2_DATA);  // eşlik biti
  clockPulse();
  lineRelease(PS2_DATA);                         // bitiş biti
  clockPulse();
  delayMicroseconds(BYTE_WAIT);
  return 0;
}

// Teraziden gelen bir baytı okur (terazi istek gönderdiğinde).
int ps2Read(unsigned char *value) {
  unsigned long since = millis();
  while (digitalRead(PS2_DATA) != LOW || digitalRead(PS2_CLK) != HIGH) {
    if (millis() - since > 30) return -1;
  }
  unsigned int data = 0;
  unsigned char calcParity = 1, recvParity = 0;
  clockPulse();
  for (unsigned int bit = 0x01; bit < 0x0100; bit <<= 1) {
    if (digitalRead(PS2_DATA) == HIGH) { data |= bit; calcParity ^= 1; }
    clockPulse();
  }
  if (digitalRead(PS2_DATA) == HIGH) recvParity = 1;
  clockPulse();                                  // bitiş biti
  delayMicroseconds(CLK_HALF);                   // onay biti
  lineLow(PS2_DATA);
  lineLow(PS2_CLK);
  delayMicroseconds(CLK_FULL);
  lineRelease(PS2_CLK);
  delayMicroseconds(CLK_HALF);
  lineRelease(PS2_DATA);
  *value = data & 0xFF;
  return recvParity == calcParity ? 0 : -2;
}

void ack() {
  for (int i = 0; i < 50 && ps2Write(0xFA) != 0; i++) delay(2);
}

// Terazinin klavyeye gönderdiği komutları yanıtlar.
void replyToHost(unsigned char cmd) {
  unsigned char val;
  switch (cmd) {
    case 0xFF:  // sıfırla
      ack();
      delay(10);
      for (int i = 0; i < 50 && ps2Write(0xAA) != 0; i++) delay(2);
      break;
    case 0xF2:  // kimlik
      ack();
      ps2Write(0xAB);
      ps2Write(0x83);
      break;
    case 0xF3:  // tekrar hızı
    case 0xED:  // ışıklar
      ack();
      if (ps2Read(&val) == 0) { ack(); if (cmd == 0xED) leds = val; }
      break;
    case 0xF0:  // tarama kodu seti
      ack();
      if (ps2Read(&val) == 0) { ack(); if (val == 0) ps2Write(0x02); }
      break;
    case 0xEE:  // yankı
      ps2Write(0xEE);
      break;
    default:    // F4, F5, F6, FE ve diğerleri
      ack();
      break;
  }
}

void serviceHost() {
  if (digitalRead(PS2_CLK) == HIGH && digitalRead(PS2_DATA) == LOW) {
    unsigned char cmd;
    if (ps2Read(&cmd) == 0) {
      Serial.print("Terazi komutu: 0x");
      Serial.println(cmd, HEX);
      replyToHost(cmd);
    }
  }
}

// Bir baytı gönderene kadar dener; bu sırada terazinin isteklerini de yanıtlar.
bool sendByte(unsigned char b) {
  unsigned long start = millis();
  while (millis() - start < 1500) {
    serviceHost();
    if (ps2Write(b) == 0) return true;
    delay(2);
  }
  return false;
}

bool sendKey(unsigned char code, bool ext) {
  if (ext && !sendByte(0xE0)) return false;
  if (!sendByte(code)) return false;
  delay(KEY_HOLD_MS);
  if (ext && !sendByte(0xE0)) return false;
  if (!sendByte(0xF0)) return false;
  if (!sendByte(code)) return false;
  delay(KEY_GAP_MS);
  return true;
}

// ---------- Tuş tablosu ----------
struct KeyDef { const char *name; unsigned char code; bool ext; };
const KeyDef KEYS[] = {
  {"ENTER", 0x5A, false}, {"KPENTER", 0x5A, true}, {"ESC", 0x76, false}, {"BKSP", 0x66, false},
  {"TAB", 0x0D, false}, {"SPACE", 0x29, false}, {"RIGHT", 0x74, true}, {"LEFT", 0x6B, true},
  {"UP", 0x75, true}, {"DOWN", 0x72, true}, {"HOME", 0x6C, true}, {"END", 0x69, true},
  {"PGUP", 0x7D, true}, {"PGDN", 0x7A, true}, {"INSERT", 0x70, true}, {"DELETE", 0x71, true},
  {"NUMLOCK", 0x77, false}, {"KPPLUS", 0x79, false}, {"KPMINUS", 0x7B, false}, {"KPSTAR", 0x7C, false},
  {"KPSLASH", 0x4A, true}, {"KPDOT", 0x71, false},
  {"F1", 0x05, false}, {"F2", 0x06, false}, {"F3", 0x04, false}, {"F4", 0x0C, false},
  {"F5", 0x03, false}, {"F6", 0x0B, false}, {"F7", 0x83, false}, {"F8", 0x0A, false},
  {"F9", 0x01, false}, {"F10", 0x09, false}, {"F11", 0x78, false}, {"F12", 0x07, false},
  {"MINUS", 0x4E, false}, {"EQUAL", 0x55, false}, {"COMMA", 0x41, false}, {"PERIOD", 0x49, false},
  {"SLASH", 0x4A, false}, {"SEMICOLON", 0x4C, false}, {"QUOTE", 0x52, false}, {"LBRACKET", 0x54, false},
  {"RBRACKET", 0x5B, false}, {"BACKSLASH", 0x5D, false}, {"GRAVE", 0x0E, false}, {"INTL", 0x61, false},
  {"CAPS", 0x58, false}, {"SCROLL", 0x7E, false}, {"APPS", 0x2F, true}, {"LGUI", 0x1F, true},
  {"LSHIFT", 0x12, false}, {"SHIFT", 0x12, false}, {"LCTRL", 0x14, false}, {"CTRL", 0x14, false},
  {"LALT", 0x11, false}, {"ALT", 0x11, false},
};
const unsigned char TOP_DIGITS[10] = {0x45, 0x16, 0x1E, 0x26, 0x25, 0x2E, 0x36, 0x3D, 0x3E, 0x46};
const unsigned char PAD_DIGITS[10] = {0x70, 0x69, 0x72, 0x7A, 0x6B, 0x73, 0x74, 0x6C, 0x75, 0x7D};
const unsigned char LETTERS[26] = {0x1C, 0x32, 0x21, 0x23, 0x24, 0x2B, 0x34, 0x33, 0x43, 0x3B, 0x42, 0x4B, 0x3A,
                                   0x31, 0x44, 0x4D, 0x15, 0x2D, 0x1B, 0x2C, 0x3C, 0x2A, 0x1D, 0x22, 0x35, 0x1A};

// Tuşu adıyla bulur. Bulamazsa false döner.
bool findKey(const char *name, unsigned char &code, bool &ext) {
  if (name[0] && !name[1] && name[0] >= 'A' && name[0] <= 'Z') { code = LETTERS[name[0] - 'A']; ext = false; return true; }
  for (const KeyDef &k : KEYS) {
    if (strcmp(k.name, name) == 0) { code = k.code; ext = k.ext; return true; }
  }
  return false;
}

bool pressOnly(unsigned char code, bool ext) {
  if (ext && !sendByte(0xE0)) return false;
  return sendByte(code);
}
bool releaseOnly(unsigned char code, bool ext) {
  if (ext && !sendByte(0xE0)) return false;
  if (!sendByte(0xF0)) return false;
  return sendByte(code);
}

// "SHIFT+P" gibi birlikte basılan tuşlar: önce değiştiriciler basılır, sonra tuş, sonra hepsi bırakılır.
// Dönüş: 0 = tamam, 1 = tuş bilinmiyor, 2 = terazi cevapsız.
int pressCombo(char *name) {
  const int MAXK = 4;
  unsigned char codes[MAXK];
  bool exts[MAXK];
  int n = 0;
  char *save = nullptr;
  for (char *part = strtok_r(name, "+", &save); part; part = strtok_r(nullptr, "+", &save)) {
    if (n >= MAXK || !findKey(part, codes[n], exts[n])) return 1;
    n++;
  }
  if (n == 0) return 1;
  for (int i = 0; i < n - 1; i++) if (!pressOnly(codes[i], exts[i])) return 2;
  bool ok = sendKey(codes[n - 1], exts[n - 1]);
  for (int i = n - 2; i >= 0; i--) ok = releaseOnly(codes[i], exts[i]) && ok;
  delay(KEY_GAP_MS);
  return ok ? 0 : 2;
}

// ---------- Komut çalıştırma ----------
void reply(const char *msg) {
  Serial.println(msg);
  String s = String(msg) + "\n";
  txChar.writeValue((const uint8_t *)s.c_str(), s.length());
}

void runLine(char *line) {
  Serial.print("Komut: ");
  Serial.println(line);
  char *save = nullptr;
  for (char *tok = strtok_r(line, " \t\r", &save); tok; tok = strtok_r(nullptr, " \t\r", &save)) {
    for (char *p = tok; *p; p++) *p = toupper(*p);
    char kind = tok[0];
    const char *arg = tok + 1;
    // Yanıtlar 20 baytı geçmesin diye kısa tutuldu (Bluetooth paket sınırı).
    if (kind == 'D' || kind == 'N' || kind == 'P') {
      for (const char *c = arg; *c; c++) {
        if (*c < '0' || *c > '9') { reply("ERR rakam degil"); return; }
        const unsigned char code = kind == 'N' ? PAD_DIGITS[*c - '0'] : TOP_DIGITS[*c - '0'];
        if (!sendKey(code, false)) { reply("ERR terazi cevapsiz"); return; }
      }
    } else if (kind == 'K') {
      char name[24];
      strncpy(name, arg, sizeof(name) - 1);
      name[sizeof(name) - 1] = 0;
      const int r = pressCombo(name);
      if (r == 1) { reply("ERR tus bilinmiyor"); return; }
      if (r == 2) { reply("ERR terazi cevapsiz"); return; }
    } else if (kind == 'X') {
      bool ext = false;
      if (arg[0] == 'E' && arg[1] == '0' && arg[2]) { ext = true; arg += 2; }
      char *end = nullptr;
      const unsigned long v = strtoul(arg, &end, 16);
      if (!arg[0] || *end || v == 0 || v > 0xFF) { reply("ERR kod hatali"); return; }
      if (!sendKey((unsigned char)v, ext)) { reply("ERR terazi cevapsiz"); return; }
    } else if (kind == 'W') {
      unsigned long ms = strtoul(arg, nullptr, 10);
      if (ms > 10000UL) ms = 10000UL;
      unsigned long start = millis();
      while (millis() - start < ms) { serviceHost(); BLE.poll(); }
    } else {
      reply("ERR komut yok");
      return;
    }
  }
  reply("OK");
}

void onRx(BLEDevice central, BLECharacteristic characteristic) {
  int n = characteristic.valueLength();
  const uint8_t *d = characteristic.value();
  for (int i = 0; i < n; i++) {
    char ch = (char)d[i];
    if (ch == '\n') {
      if (!hasPending) {
        lineBuf[lineLen] = 0;
        strcpy(pending, lineBuf);
        hasPending = true;
      }
      lineLen = 0;
    } else if (ch != '\r' && lineLen < (int)sizeof(lineBuf) - 1) {
      lineBuf[lineLen++] = ch;
    }
  }
}

void onConnect(BLEDevice central) {
  Serial.print("Baglandi: ");
  Serial.println(central.address());
  digitalWrite(LED_BUILTIN, HIGH);
}

void onDisconnect(BLEDevice central) {
  Serial.println("Baglanti koptu");
  digitalWrite(LED_BUILTIN, LOW);
  lineLen = 0;
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
  lineRelease(PS2_DATA);
  lineRelease(PS2_CLK);

  if (!BLE.begin()) {
    Serial.println("BLE baslatilamadi");
    while (true) { digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN)); delay(200); }
  }
  BLE.setLocalName("Terazi-R4");
  BLE.setDeviceName("Terazi-R4");
  BLE.setAdvertisedService(nus);
  nus.addCharacteristic(rxChar);
  nus.addCharacteristic(txChar);
  BLE.addService(nus);
  rxChar.setEventHandler(BLEWritten, onRx);
  BLE.setEventHandler(BLEConnected, onConnect);
  BLE.setEventHandler(BLEDisconnected, onDisconnect);
  BLE.advertise();
  Serial.println("Terazi-R4 hazir, Bluetooth yayini basladi");

  delay(500);
  for (int i = 0; i < 50 && ps2Write(0xAA) != 0; i++) delay(10);  // "klavye hazır" mesajı
}

void loop() {
  BLE.poll();
  serviceHost();
  if (hasPending) {
    char line[128];
    strcpy(line, pending);
    hasPending = false;
    runLine(line);
  }
}
