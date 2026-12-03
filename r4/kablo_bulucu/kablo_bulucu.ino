// Kablo bulucu: multimetre olmadan PS/2 fare kablosunun tellerini bulmak için.
// Bağlantı: kırmızı -> A0, yeşil -> A1, beyaz -> A2, siyah -> A3. Başka hiçbir şey bağlamayın.
// Her telin gerilimini Seri Monitör'e (115200) yazar ve kartın LED ekranında gösterir:
// 0 V olan (GND'ye değen) telin sütunu yanar. Sütunlar soldan sağa A0, A1, A2, A3.
#include "Arduino_LED_Matrix.h"

ArduinoLEDMatrix matrix;
const uint8_t PINS[4] = {A0, A1, A2, A3};
const char *NAMES[4] = {"A0 kirmizi", "A1 yesil", "A2 beyaz", "A3 siyah"};
uint8_t frame[8][12];

void setup() {
  Serial.begin(115200);
  matrix.begin();
  // Dahili pull-up: boşta kalan tel yaklaşık 5 V okunur, GND'ye değen tel 0 V okunur.
  for (uint8_t i = 0; i < 4; i++) pinMode(PINS[i], INPUT_PULLUP);
}

void loop() {
  memset(frame, 0, sizeof(frame));
  for (uint8_t i = 0; i < 4; i++) {
    float v = analogRead(PINS[i]) * 5.0f / 1023.0f;
    Serial.print(NAMES[i]);
    Serial.print(": ");
    Serial.print(v, 2);
    Serial.print(" V   ");
    bool low = v < 1.0f;
    // Her tel için 2 sütunluk çubuk: 0 V ise dolu, değilse sadece alt nokta (çerçeve).
    for (uint8_t r = 0; r < 8; r++) {
      if (low || r == 7) { frame[r][i * 3] = 1; frame[r][i * 3 + 1] = 1; }
    }
  }
  Serial.println();
  matrix.renderBitmap(frame, 8, 12);
  delay(300);
}
