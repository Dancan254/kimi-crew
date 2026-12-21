export const COMMAND_CENTER_WORKLET_JS = `class CrewPcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    const pcm = new Int16Array(input.length);
    for (let index = 0; index < input.length; index += 1) {
      const sample = Math.max(-1, Math.min(1, input[index]));
      pcm[index] = sample < 0 ? sample * 32768 : sample * 32767;
    }
    this.port.postMessage(pcm.buffer, [pcm.buffer]);
    return true;
  }
}
registerProcessor("crew-pcm-capture", CrewPcmCapture);
`;

export const COMMAND_CENTER_WEBSOCKET_JS = `"use strict";

(() => {
  class CrewWebSocketVoice {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.socket = undefined;
      this.session = undefined;
      this.pending = new Map();
      this.stream = undefined;
      this.audioContext = undefined;
      this.audioSource = undefined;
      this.audioNode = undefined;
      this.track = undefined;
      this.capturing = false;
      this.playbacks = new Set();
      this.playbackContext = undefined;
      this.latestGeneration = 0;
      this.connecting = undefined;
      this.clearingPlayback = false;
    }

    async connect(session) {
      this.session = session;
      const url = new URL(session.wsUrl, window.location.href);
      url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      const opened = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("WebSocket voice authentication timed out")), 7000);
        socket.addEventListener("open", () => {
          socket.send(JSON.stringify({ type: "authenticate", ticket: session.ticket }));
        });
        socket.addEventListener("message", (event) => {
          if (this.connecting !== opened) {
            return;
          }
          if (this.handleMessage(event) === "ready") {
            clearTimeout(timeout);
            resolve();
          }
        });
        socket.addEventListener("close", () => {
          clearTimeout(timeout);
          reject(new Error("WebSocket voice closed during authentication"));
        });
        socket.addEventListener("error", () => {
          clearTimeout(timeout);
          reject(new Error("WebSocket voice connection failed"));
        });
      });
      this.connecting = opened;
      socket.addEventListener("message", (event) => {
        if (this.connecting === opened) {
          return;
        }
        this.handleMessage(event);
      });
      socket.addEventListener("close", () => {
        for (const pending of this.pending.values()) {
          pending.reject(new Error("WebSocket voice disconnected"));
        }
        this.pending.clear();
        this.stopCapture();
        this.clearPlayback();
        if (this.playbackContext && this.playbackContext.state !== "closed") {
          void this.playbackContext.close();
        }
        this.playbackContext = undefined;
        if (this.connecting !== opened) {
          this.callbacks.onDisconnect();
        }
      });
      try {
        await opened;
      } finally {
        if (this.connecting === opened) {
          this.connecting = undefined;
        }
      }
      return this;
    }

    handleMessage(event) {
      if (typeof event.data !== "string") {
        void this.enqueueAudioChunk(event.data);
        return "";
      }
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        this.callbacks.onError(new Error("The voice server sent invalid JSON"));
        return "";
      }
      if (message.type === "ready") {
        return "ready";
      }
      if (message.type === "voice_event") {
        const generation = message.event?.generation;
        if (typeof generation === "number") {
          this.latestGeneration = Math.max(this.latestGeneration, generation);
        }
        this.callbacks.onEvent(message.event);
        return "";
      }
      if (message.type === "audio_start") {
        this.startAudioStream(message);
        return "";
      }
      if (message.type === "audio_end") {
        this.endAudioStream(message);
        return "";
      }
      if (message.type === "audio") {
        void this.enqueueAudio(message);
        return "";
      }
      if (message.type === "rpc_result") {
        const pending = this.pending.get(message.requestId);
        if (!pending) {
          return "";
        }
        this.pending.delete(message.requestId);
        clearTimeout(pending.timeout);
        if (message.status === "ok") {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(message.error || "WebSocket voice operation failed"));
        }
        return "";
      }
      if (message.type === "error") {
        this.callbacks.onError(new Error(message.error || "WebSocket voice failed"));
      }
      return "";
    }

    request(method, payload) {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error("WebSocket voice is not connected"));
      }
      const requestId = crypto.randomUUID();
      const message = {
        type: method,
        requestId,
        ...payload,
        ...((method === "start_turn" || method === "start_stream") && this.audioContext
          ? { sampleRate: this.audioContext.sampleRate }
          : {}),
      };
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error(method + " timed out"));
        }, 15000);
        this.pending.set(requestId, { resolve, reject, timeout });
        this.socket.send(JSON.stringify(message));
      });
    }

    async microphoneTrack() {
      if (this.track) {
        return this.track;
      }
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
        throw new Error("This browser does not support WebSocket microphone capture");
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        video: false,
      });
      try {
        this.audioContext = new AudioContext();
        await this.audioContext.audioWorklet.addModule("/assets/pcm-capture-worklet.js");
        this.audioSource = this.audioContext.createMediaStreamSource(this.stream);
        this.audioNode = new AudioWorkletNode(this.audioContext, "crew-pcm-capture");
        this.audioNode.port.onmessage = (event) => {
          if (this.capturing && this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(event.data);
          }
        };
        this.audioSource.connect(this.audioNode);
        this.audioNode.connect(this.audioContext.destination);
        this.track = {
          mute: async () => {
            this.capturing = false;
          },
          unmute: async () => {
            await this.audioContext.resume();
            this.capturing = true;
          },
          stop: () => this.stopCapture(),
        };
        return this.track;
      } catch (error) {
        this.stopCapture();
        throw error;
      }
    }

    stopCapture() {
      this.capturing = false;
      this.audioSource?.disconnect();
      this.audioNode?.disconnect();
      if (this.audioNode) {
        this.audioNode.port.onmessage = null;
      }
      for (const track of this.stream?.getTracks() || []) {
        track.stop();
      }
      if (this.audioContext && this.audioContext.state !== "closed") {
        void this.audioContext.close();
      }
      this.stream = undefined;
      this.audioSource = undefined;
      this.audioNode = undefined;
      this.audioContext = undefined;
      this.track = undefined;
    }

    async enqueueAudio(message) {
      const generation = message.generation;
      if (!message.utteranceId || !Number.isInteger(generation) || typeof message.data !== "string") {
        this.callbacks.onError(new Error("The voice server sent an invalid audio response"));
        return;
      }
      if (generation < this.latestGeneration || this.callbacks.visualOutput()) {
        this.playbackDone(message.utteranceId, generation);
        return;
      }
      try {
        const binary = atob(message.data);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        const url = URL.createObjectURL(new Blob([bytes], { type: message.contentType || "audio/mpeg" }));
        const element = new Audio(url);
        element.setAttribute("aria-label", "Crew spoken response");
        const playback = {
          kind: "file",
          element,
          url,
          utteranceId: message.utteranceId,
          generation,
          started: false,
          startNotified: false,
          finished: false,
        };
        this.playbacks.add(playback);
        element.addEventListener("playing", () => this.notifyPlaybackStarted(playback));
        element.addEventListener("ended", () => this.finishPlayback(playback, true));
        element.addEventListener("error", () => {
          if (!playback.finished) {
            this.send({ type: "playback_error", utteranceId: playback.utteranceId, generation: playback.generation, error: "Browser audio decoding or playback failed" });
          }
          this.callbacks.onPlayback("Visual only", "Browser audio decoding failed; the text response remains available");
          this.finishPlayback(playback, false);
        });
        document.getElementById("voice-playback").append(element);
        this.playNext();
      } catch (error) {
        this.send({ type: "playback_error", utteranceId: message.utteranceId, generation, error: String(error) });
        this.callbacks.onError(error);
      }
    }

    startAudioStream(message) {
      const generation = message.generation;
      if (!message.utteranceId || !Number.isInteger(generation) || message.contentType !== "audio/pcm"
        || message.encoding !== "pcm_s16le" || message.channels !== 1
        || !Number.isInteger(message.sampleRate) || message.sampleRate < 8000 || message.sampleRate > 96000) {
        this.callbacks.onError(new Error("The voice server sent invalid streaming audio metadata"));
        return;
      }
      if (generation < this.latestGeneration || this.callbacks.visualOutput()) {
        this.playbackDone(message.utteranceId, generation);
        return;
      }
      if (this.pcmPlayback(message.utteranceId, generation)) {
        return;
      }
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) {
        this.send({ type: "playback_error", utteranceId: message.utteranceId, generation, error: "Web Audio is unavailable" });
        return;
      }
      if (!this.playbackContext || this.playbackContext.state === "closed") {
        this.playbackContext = new AudioContextClass();
      }
      const playback = {
        kind: "pcm",
        context: this.playbackContext,
        utteranceId: message.utteranceId,
        generation,
        sampleRate: message.sampleRate,
        started: false,
        startNotified: false,
        finished: false,
        ended: false,
        buffered: [],
        bufferedBytes: 0,
        carry: new Uint8Array(0),
        sources: new Set(),
        nextStart: 0,
        startTimer: undefined,
        notificationAt: undefined,
      };
      this.playbacks.add(playback);
      void playback.context.resume().catch((error) => {
        if (!playback.finished) {
          this.send({ type: "playback_error", utteranceId: playback.utteranceId, generation: playback.generation, error: String(error) });
        }
        this.finishPlayback(playback, false);
      });
    }

    endAudioStream(message) {
      const playback = this.pcmPlayback(message.utteranceId, message.generation);
      if (!playback || playback.finished) {
        return;
      }
      playback.ended = true;
      if (message.error) {
        this.send({ type: "playback_error", utteranceId: playback.utteranceId, generation: playback.generation, error: String(message.error) });
        this.finishPlayback(playback, false);
        return;
      }
      if (playback.carry.byteLength !== 0) {
        this.send({ type: "playback_error", utteranceId: playback.utteranceId, generation: playback.generation, error: "Incomplete PCM sample" });
        this.finishPlayback(playback, false);
        return;
      }
      this.finishPcmIfEnded(playback);
    }

    async enqueueAudioChunk(data) {
      try {
        if (!(data instanceof ArrayBuffer) || data.byteLength < 4) {
          throw new Error("The voice server sent an invalid binary audio chunk");
        }
        const view = new DataView(data);
        const headerLength = view.getUint32(0);
        if (headerLength > data.byteLength - 4) {
          throw new Error("The voice server sent an invalid audio chunk header");
        }
        const headerBytes = new Uint8Array(data, 4, headerLength);
        const message = JSON.parse(new TextDecoder().decode(headerBytes));
        const generation = message.generation;
        if (message.type !== "audio_chunk" || !message.utteranceId || !Number.isInteger(generation)) {
          throw new Error("The voice server sent invalid audio chunk metadata");
        }
        if (generation < this.latestGeneration || this.callbacks.visualOutput()) {
          this.playbackDone(message.utteranceId, generation);
          return;
        }
        const playback = this.pcmPlayback(message.utteranceId, generation);
        if (!playback || playback.finished) {
          return;
        }
        const incoming = new Uint8Array(data, 4 + headerLength);
        const combined = new Uint8Array(playback.carry.byteLength + incoming.byteLength);
        combined.set(playback.carry, 0);
        combined.set(incoming, playback.carry.byteLength);
        const completeLength = combined.byteLength - combined.byteLength % 2;
        playback.carry = combined.slice(completeLength);
        if (completeLength > 0) {
          playback.buffered.push(combined.slice(0, completeLength));
          playback.bufferedBytes += completeLength;
        }
        if (!playback.started) {
          this.playNext();
        } else {
          this.schedulePcmPlayback(playback);
        }
      } catch (error) {
        this.callbacks.onError(error);
      }
    }

    pcmPlayback(utteranceId, generation) {
      return [...this.playbacks].find((playback) => playback.kind === "pcm"
        && playback.utteranceId === utteranceId && playback.generation === generation);
    }

    startPcmPlayback(playback) {
      playback.started = true;
      playback.nextStart = playback.context.currentTime + 0.03;
      this.schedulePcmPlayback(playback);
    }

    schedulePcmPlayback(playback) {
      if (playback.finished || playback.bufferedBytes === 0) {
        this.finishPcmIfEnded(playback);
        return;
      }
      const bytes = new Uint8Array(playback.bufferedBytes);
      let offset = 0;
      for (const chunk of playback.buffered) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      playback.buffered = [];
      playback.bufferedBytes = 0;
      const buffer = playback.context.createBuffer(1, bytes.byteLength / 2, playback.sampleRate);
      const samples = buffer.getChannelData(0);
      const pcm = new DataView(bytes.buffer);
      for (let index = 0; index < samples.length; index += 1) {
        const sample = pcm.getInt16(index * 2, true);
        samples[index] = sample < 0 ? sample / 32768 : sample / 32767;
      }
      const source = playback.context.createBufferSource();
      source.buffer = buffer;
      source.connect(playback.context.destination);
      const startsAt = Math.max(playback.nextStart, playback.context.currentTime + 0.01);
      playback.nextStart = startsAt + buffer.duration;
      playback.sources.add(source);
      source.onended = () => {
        playback.sources.delete(source);
        source.disconnect();
        this.finishPcmIfEnded(playback);
      };
      source.start(startsAt);
      this.schedulePcmStartNotification(playback, startsAt);
    }

    schedulePcmStartNotification(playback, startsAt) {
      if (playback.startNotified || (playback.startTimer !== undefined && playback.notificationAt <= startsAt)) {
        return;
      }
      playback.notificationAt = startsAt;
      if (playback.startTimer !== undefined) {
        clearTimeout(playback.startTimer);
      }
      const check = () => {
        if (playback.finished || playback.startNotified) {
          return;
        }
        if (playback.context.state === "running" && playback.context.currentTime >= startsAt) {
          this.notifyPlaybackStarted(playback);
          return;
        }
        playback.startTimer = setTimeout(check, 5);
      };
      playback.startTimer = setTimeout(check, Math.max(0, (startsAt - playback.context.currentTime) * 1000));
    }

    finishPcmIfEnded(playback) {
      if (playback.ended && playback.bufferedBytes === 0 && playback.sources.size === 0 && !playback.finished) {
        this.finishPlayback(playback, true);
      }
    }

    playNext() {
      if (this.clearingPlayback || [...this.playbacks].some((playback) => playback.started && !playback.finished)) {
        return;
      }
      const playback = [...this.playbacks].find((candidate) => !candidate.started && !candidate.finished);
      if (!playback) {
        return;
      }
      if (playback.generation < this.latestGeneration || this.callbacks.visualOutput()) {
        this.finishPlayback(playback, true);
        return;
      }
      if (playback.kind === "pcm") {
        this.startPcmPlayback(playback);
        return;
      }
      playback.started = true;
      playback.element.play().then(() => {
        this.notifyPlaybackStarted(playback);
      }).catch((error) => {
        if (!playback.finished) {
          this.send({ type: "playback_error", utteranceId: playback.utteranceId, generation: playback.generation, error: String(error) });
          this.callbacks.onPlayback("Visual only", "Browser playback was blocked; the text response remains available");
        }
        this.finishPlayback(playback, false);
      });
    }

    finishPlayback(playback, notify) {
      if (playback.finished) {
        return;
      }
      playback.finished = true;
      if (playback.startTimer !== undefined) {
        clearTimeout(playback.startTimer);
      }
      if (playback.kind === "pcm") {
        for (const source of playback.sources) {
          source.onended = null;
          try {
            source.stop();
          } catch {
          }
          source.disconnect();
        }
        playback.sources.clear();
      } else {
        playback.element.pause();
        URL.revokeObjectURL(playback.url);
        playback.element.remove();
      }
      this.playbacks.delete(playback);
      if (notify) {
        this.playbackDone(playback.utteranceId, playback.generation);
      }
      this.callbacks.onPlayback("Ended", "WebSocket audio playback ended");
      this.playNext();
    }

    notifyPlaybackStarted(playback) {
      if (playback.finished || playback.startNotified || playback.generation < this.latestGeneration || this.callbacks.visualOutput()) {
        return;
      }
      playback.startNotified = true;
      this.callbacks.onPlayback("Playing", "WebSocket audio playing; interruption remains available");
      this.send({ type: "playback_started", utteranceId: playback.utteranceId, generation: playback.generation });
    }

    playbackDone(utteranceId, generation) {
      this.send({ type: "playback_done", utteranceId, generation });
    }

    clearPlayback() {
      this.clearingPlayback = true;
      try {
        for (const playback of [...this.playbacks]) {
          this.finishPlayback(playback, true);
        }
        document.getElementById("voice-playback").replaceChildren();
      } finally {
        this.clearingPlayback = false;
      }
    }

    send(message) {
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify(message));
      }
    }

    dispose() {
      this.stopCapture();
      this.clearPlayback();
      if (this.playbackContext && this.playbackContext.state !== "closed") {
        void this.playbackContext.close();
      }
      this.playbackContext = undefined;
      if (this.socket && this.socket.readyState < WebSocket.CLOSING) {
        this.socket.close(1000, "User disconnected");
      }
      this.socket = undefined;
      for (const pending of this.pending.values()) {
        pending.reject(new Error("WebSocket voice disconnected"));
        clearTimeout(pending.timeout);
      }
      this.pending.clear();
    }
  }

  window.CrewWebSocketVoice = CrewWebSocketVoice;
})();
`;
