// Kablo bulucu: multimetre olmadan PS/2 fare kablosunun tellerini bulmak için.
// Bağlantı: kırmızı -> A0, yeşil -> A1, beyaz -> A2, siyah -> A3. Başka hiçbir şey (GND dahil) bağlamayın.
// 0 V olan (GND'ye bağlı) tellerin numarası kartın LED ekranında rakam olarak görünür:
//   0 = kırmızı, 1 = yeşil, 2 = beyaz, 3 = siyah.  Hiçbiri 0 V değilse ekranda "-" görünür.
// Aynı bilgi Seri Monitör'e (115200) de yazılır.
#include "Arduino_LED_Matrix.h"

ArduinoLEDMatrix matrix;
const uint8_t PINS[4] = {A0, A1, A2, A3};
const char *NAMES[4] = {"0 kirmizi", "1 yesil", "2 beyaz", "3 siyah"};
uint8_t frame[8][12];

// 3x5 rakamlar (her satır 3 bit, soldan sağa)
const uint8_t FONT[5][5] = {
  {7, 5, 5, 5, 7},  // 0
  {2, 6, 2, 2, 7},  // 1
  {7, 1, 7, 4, 7},  // 2
  {7, 1, 7, 1, 7},  // 3
  {0, 0, 7, 0, 0},  // -
};

void drawGlyph(uint8_t g, uint8_t col) {
  for (uint8_t r = 0; r < 5; r++)
    for (uint8_t c = 0; c < 3; c++)
      if (FONT[g][r] & (4 >> c)) frame[r + 1][col + c] = 1;
}

void setup() {
  Serial.begin(115200);
  matrix.begin();
  // Dahili pull-up: boştaki tel 5 V (HIGH), GND'ye bağlı tel 0 V (LOW) okunur.
  for (uint8_t i = 0; i < 4; i++) pinMode(PINS[i], INPUT_PULLUP);
}

void loop() {
  memset(frame, 0, sizeof(frame));
  uint8_t shown = 0;
  for (uint8_t i = 0; i < 4; i++) {
    bool low = digitalRead(PINS[i]) == LOW;
    Serial.print(NAMES[i]);
    Serial.print(low ? ": 0 V (GND)   " : ": 5 V        ");
    if (low && shown < 3) drawGlyph(i, shown++ * 4);
  }
  if (!shown) drawGlyph(4, 4);
  Serial.println();
  matrix.renderBitmap(frame, 8, 12);
  delay(300);
}
