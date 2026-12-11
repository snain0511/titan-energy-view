/*
 * Minimal MQTT 3.1.1 client over WebSocket: it connects, subscribes and receives. Its one publish is
 * used only to leave this phone's notification address for the display (titan/<id>/push/<key>);
 * the broker lets the viewer login publish nowhere else, so the page still cannot control anything.
 */
(function () {
  "use strict";

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function str(s) {
    const b = enc.encode(s);
    return [b.length >> 8, b.length & 255, ...b];
  }

  function packet(type, body) {
    const len = [];
    let n = body.length;
    do {
      let d = n % 128;
      n = Math.floor(n / 128);
      len.push(n > 0 ? d | 128 : d);
    } while (n > 0);
    return new Uint8Array([type, ...len, ...body]);
  }

  class MqttLite {
    /**
     * url: wss://host:port/path. opts: {username, password, topics: [..], onMessage(topic, text, retained),
     * onState(state, detail)}. States: "connecting", "connected", "closed", "refused".
     */
    constructor(url, opts) {
      this.url = url;
      this.o = opts;
      this.buf = new Uint8Array(0);
      this.retry = 1000;
      this.stopped = false;
      this.open();
    }

    open() {
      this.o.onState("connecting");
      let ws;
      try {
        ws = new WebSocket(this.url, "mqtt");
      } catch (e) {
        this.o.onState("refused", "Broker address is not valid");
        return;
      }
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        const id = "web-" + Math.random().toString(36).slice(2, 10);
        let flags = 0x02;  // clean session
        const pay = [...str(id)];
        if (this.o.username) {
          flags |= 0x80;
          pay.push(...str(this.o.username));
        }
        if (this.o.password) {
          flags |= 0x40;
          pay.push(...str(this.o.password));
        }
        ws.send(packet(0x10, [...str("MQTT"), 4, flags, 0, 30, ...pay]));
      };
      ws.onmessage = (ev) => this.data(new Uint8Array(ev.data));
      ws.onclose = () => {
        this.up = false;
        clearInterval(this.ping);
        if (this.stopped) {
          return;
        }
        this.o.onState("closed");
        this.timer = setTimeout(() => this.open(), this.retry);
        this.retry = Math.min(this.retry * 2, 30000);
      };
      ws.onerror = () => {};
    }

    data(chunk) {
      const all = new Uint8Array(this.buf.length + chunk.length);
      all.set(this.buf);
      all.set(chunk, this.buf.length);
      let p = 0;
      while (p + 2 <= all.length) {
        let len = 0, mul = 1, i = p + 1, ok = false;
        for (; i < all.length && i < p + 5; i++) {
          len += (all[i] & 127) * mul;
          mul *= 128;
          if (!(all[i] & 128)) {
            ok = true;
            break;
          }
        }
        if (!ok || i + 1 + len > all.length) {
          break;  // packet not complete yet
        }
        this.handle(all[p], all.subarray(i + 1, i + 1 + len));
        p = i + 1 + len;
      }
      this.buf = all.slice(p);
    }

    handle(head, body) {
      const type = head >> 4;
      if (type === 2) {  // CONNACK
        if (body[1] !== 0) {
          const why = {4: "Wrong user name or password", 5: "Not allowed"}[body[1]] || "Refused (" + body[1] + ")";
          this.stop();
          this.o.onState("refused", why);
          return;
        }
        this.retry = 1000;
        const subs = [];
        for (const t of this.o.topics) {
          subs.push(...str(t), 0);
        }
        this.ws.send(packet(0x82, [0, 1, ...subs]));
        this.ping = setInterval(() => this.ws.send(new Uint8Array([0xC0, 0])), 20000);
        this.up = true;
        this.o.onState("connected");
      } else if (type === 3) {  // PUBLISH
        const tl = (body[0] << 8) | body[1];
        const topic = dec.decode(body.subarray(2, 2 + tl));
        const skip = ((head >> 1) & 3) ? 2 : 0;  // packet id, only for QoS 1 and 2
        this.o.onMessage(topic, dec.decode(body.subarray(2 + tl + skip)), !!(head & 1));
      }
    }

    /** QoS 0. Returns false when not connected. */
    publish(topic, text, retain) {
      if (!this.ws || this.ws.readyState !== 1 || !this.up) return false;
      this.ws.send(packet(0x30 | (retain ? 1 : 0), [...str(topic), ...enc.encode(text)]));
      return true;
    }

    stop() {
      this.stopped = true;
      clearTimeout(this.timer);
      clearInterval(this.ping);
      if (this.ws && this.ws.readyState <= 1) {
        try {
          this.ws.send(new Uint8Array([0xE0, 0]));
        } catch (e) { /* closing anyway */ }
        this.ws.close();
      }
    }
  }

  window.MqttLite = MqttLite;
})();
