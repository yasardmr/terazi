// ble.js — Telefon/tablet ile Arduino UNO R4 WiFi arasındaki Bluetooth (BLE) bağlantısı.
// R4 "Nordic UART" servisini yayınlar. Telefon satır satır komut gönderir, R4 "OK" ya da "ERR" ile yanıt verir.
// Komutlar: D0012 (üst sıra rakamlar), N0012 (tuş takımı rakamları), KRIGHT (adlı tuş), W500 (bekle, ms).

export const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // telefondan R4'e (yazma)
const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // R4'ten telefona (bildirim)

export class R4Link extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.rx = null;
    this.tx = null;
    this.connected = false;
    this.buffer = '';
    this.waiters = [];
    this.manualClose = false;
  }

  get supported() {
    return 'bluetooth' in navigator;
  }

  get name() {
    return this.device?.name || '';
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async choose() {
    if (!this.supported) throw new Error('Bu tarayıcı Bluetooth desteklemiyor');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'Terazi' }, { services: [NUS_SERVICE] }],
      optionalServices: [NUS_SERVICE],
    });
    this.attach(device);
    await this.connect();
  }

  // Daha önce izin verilmiş cihaza kendiliğinden bağlanmayı dener (Chrome destekliyorsa).
  async restore() {
    if (!navigator.bluetooth?.getDevices) return false;
    try {
      const list = await navigator.bluetooth.getDevices();
      const device = list.find((d) => (d.name || '').startsWith('Terazi'));
      if (!device) return false;
      this.attach(device);
      await this.connect();
      return true;
    } catch (e) {
      console.warn('Bluetooth geri bağlanamadı', e);
      return false;
    }
  }

  attach(device) {
    if (this.device === device) return;
    this.device = device;
    device.addEventListener('gattserverdisconnected', () => this.onDisconnected());
  }

  async connect() {
    this.manualClose = false;
    this.emit('status', { state: 'connecting' });
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(NUS_SERVICE);
    this.rx = await service.getCharacteristic(NUS_RX);
    this.tx = await service.getCharacteristic(NUS_TX);
    await this.tx.startNotifications();
    this.tx.addEventListener('characteristicvaluechanged', (e) => this.onData(e));
    this.connected = true;
    this.emit('status', { state: 'connected' });
  }

  disconnect() {
    this.manualClose = true;
    try { this.device?.gatt?.disconnect(); } catch {}
  }

  async onDisconnected() {
    this.connected = false;
    this.emit('status', { state: 'disconnected' });
    for (const w of this.waiters.splice(0)) w.resolve('BAĞLANTI KOPTU');
    if (this.manualClose) return;
    for (let i = 0; i < 5 && !this.connected; i++) {
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
      try { await this.connect(); } catch {}
    }
  }

  onData(e) {
    this.buffer += new TextDecoder().decode(e.target.value);
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      this.emit('line', { line });
      if (/^(OK|ERR)/.test(line)) {
        const w = this.waiters.shift();
        w?.resolve(line);
      }
    }
  }

  // Bir komut satırı gönderir ve R4'ün yanıtını bekler.
  async send(line, timeoutMs = 6000) {
    if (!this.connected || !this.rx) throw new Error('R4 bağlı değil');
    const data = new TextEncoder().encode(line.trim() + '\n');
    const reply = new Promise((resolve) => {
      const w = { resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) { this.waiters.splice(i, 1); resolve('YANIT YOK'); }
      }, timeoutMs);
    });
    for (let i = 0; i < data.length; i += 20) {
      const chunk = data.slice(i, i + 20);
      if (this.rx.writeValueWithResponse) await this.rx.writeValueWithResponse(chunk);
      else await this.rx.writeValue(chunk);
    }
    this.emit('line', { line: '→ ' + line.trim(), outgoing: true });
    return reply;
  }
}
