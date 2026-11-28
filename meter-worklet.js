// Runs on the audio thread. Squares every sample and integrates it with the
// standard sound level meter time constants (Fast = 125 ms, Slow = 1 s).
// Posts a small summary to the main thread 20 times per second.

class LevelMeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.alphaFast = 1 - Math.exp(-1 / (0.125 * sampleRate));
    this.alphaSlow = 1 - Math.exp(-1 / (1.0 * sampleRate));
    this.reportEvery = Math.round(sampleRate / 20);
    this.reset();
    this.port.onmessage = (e) => {
      if (e.data === "reset") this.reset();
    };
  }

  reset() {
    this.fast = 0;
    this.slow = 0;
    this.sum = 0;
    this.n = 0;
    this.peak = 0;
    this.sinceReport = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    let { fast, slow, sum, peak } = this;
    const aF = this.alphaFast;
    const aS = this.alphaSlow;

    for (let i = 0; i < channel.length; i++) {
      const x = channel[i];
      const sq = x * x;
      fast += (sq - fast) * aF;
      slow += (sq - slow) * aS;
      sum += sq;
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;
    }

    this.fast = fast;
    this.slow = slow;
    this.sum = sum;
    this.peak = peak;
    this.n += channel.length;
    this.sinceReport += channel.length;

    if (this.sinceReport >= this.reportEvery) {
      this.port.postMessage({ fast, slow, sum, n: this.n, peak });
      this.sum = 0;
      this.n = 0;
      this.peak = 0;
      this.sinceReport = 0;
    }
    return true;
  }
}

registerProcessor("level-meter", LevelMeterProcessor);
