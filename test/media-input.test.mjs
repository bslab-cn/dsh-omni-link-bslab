import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  ApprovalBridge,
  CodexDriver,
  DriverRegistry,
  LedgerStore,
  OmniAdapter,
  QuotaStore,
  RunRecording,
  RunRegistry,
  SessionStore,
  WorkspaceLockManager
} from "../index.js";
import {
  inspectWavBuffer,
  MAX_AUDIO_DURATION_SEC,
  MAX_MEDIA_FILE_BYTES,
  MAX_VIDEO_DURATION_SEC
} from "../src/core/media-input.js";
import { createCodexMediaInterceptor } from "../src/host/media-input.js";

function sha256Id(buf) {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return value;
  }
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

function makePcm16Mono16kWav(durationSec = 1) {
  const sampleCount = Math.max(1, Math.round(durationSec * 16000));
  const dataSize = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE((i * 131) % 1000, 44 + i * 2);
  }
  return buf;
}

function makeMinimalPng() {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
}

function makeMinimalJpeg() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
}

function makeAsyncByteStream(buf, chunkSize = 1024, delayMs = 0) {
  return {
    async *[Symbol.asyncIterator]() {
      for (let off = 0; off < buf.length; off += chunkSize) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        yield buf.subarray(off, Math.min(buf.length, off + chunkSize));
      }
    }
  };
}

function makeWebByteStream(buf, chunkSize = 1024) {
  let off = 0;
  return new ReadableStream({
    pull(controller) {
      if (off >= buf.length) {
        controller.close();
        return;
      }
      const end = Math.min(buf.length, off + chunkSize);
      controller.enqueue(new Uint8Array(buf.subarray(off, end)));
      off = end;
    }
  });
}

function createMockWaterfallCtx() {
  const listeners = [];
  return {
    on(event, fn) {
      if (event !== "llm/stream") return () => {};
      listeners.push(fn);
      return () => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    waterfall(event, options, finalFn) {
      if (event !== "llm/stream") return finalFn();
      const chain = [...listeners];
      let idx = 0;
      const next = () => {
        if (idx >= chain.length) return finalFn();
        const fn = chain[idx++];
        return fn(options, next);
      };
      return next();
    }
  };
}

function createFakeFfmpegSpawn(handler) {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = (sig) => {
      if (child.killed) return;
      child.killed = true;
      child.emit("close", null, sig || "SIGKILL");
    };
    calls.push({ bin, args: [...args], opts });
    queueMicrotask(() => {
      handler({ bin, args, opts, child });
    });
    return child;
  };
  return { spawnFn, calls };
}

function createFakeCodexChild(onStdinLine) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      child.emit("exit", 0, "SIGTERM");
      child.emit("close", 0, "SIGTERM");
    }
  };
  let buf = "";
  child.stdin.on("data", (d) => {
    buf += d.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onStdinLine(JSON.parse(line), child);
    }
  });
  return child;
}

async function createTestHarness({
  models = [
    {
      provider: "codex",
      id: "gpt-audio-test",
      name: "GPT Audio Test",
      inputModalities: ["text", "image", "audio"],
      supportsAudio: true,
      supportsImage: true
    }
  ],
  attachments = null,
  readImage = null,
  ffmpegSpawnFn = undefined,
  config = {},
  onRunTurn
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-media-test-"));
  const registry = new DriverRegistry();
  const capturedTurns = [];

  registry.register({
    id: "codex",
    displayName: "Codex",
    family: "openai",
    probe: async () => ({ installed: true, loggedIn: true, ok: true, models }),
    runTurn: async (params) => {
      capturedTurns.push(params);
      if (onRunTurn) return onRunTurn(params);
      params.recording.push({ kind: "text-delta", text: "已收到媒体。" });
      params.recording.finish({ usage: { inputTokens: 10, outputTokens: 5 } });
      return { threadId: "thr_media_1", ok: true, aborted: false };
    }
  });
  registry.register({
    id: "claude-code",
    displayName: "Claude",
    family: "anthropic",
    probe: async () => ({
      installed: true,
      loggedIn: true,
      ok: true,
      models: [{ provider: "claude-code", id: "claude-test", name: "Claude Test", inputModalities: ["text", "image"] }]
    }),
    runTurn: async (params) => {
      capturedTurns.push(params);
      params.recording.push({ kind: "text-delta", text: "claude回复。" });
      params.recording.finish();
      return { threadId: "cl_1", ok: true };
    }
  });
  await registry.probeAll();

  const ctx = createMockWaterfallCtx();
  const mediaInterceptor = createCodexMediaInterceptor();
  const disposeInterceptor = mediaInterceptor.register(ctx);

  const adapter = new OmniAdapter({
    registry,
    runs: new RunRegistry(),
    sessions: new SessionStore(dir),
    ledger: new LedgerStore(dir),
    workspaceLock: new WorkspaceLockManager(),
    getConfig: () => ({ defaultWorkspaceRoot: dir, ...config }),
    readImage,
    mediaInterceptor,
    getAttachments: () => attachments,
    ffmpegSpawnFn
  });

  const runWaterfall = async (rawOptions, projectedOptions) => {
    const frozenRaw = deepFreeze(structuredClone(rawOptions));
    const frozenProjected = deepFreeze(structuredClone(projectedOptions ?? rawOptions));
    const chunks = [];
    const stream = ctx.waterfall("llm/stream", frozenRaw, () => adapter.stream(frozenProjected));
    for await (const ch of stream) {
      chunks.push(ch);
    }
    return chunks;
  };

  const cleanup = () => {
    disposeInterceptor();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, ctx, registry, adapter, mediaInterceptor, capturedTurns, runWaterfall, cleanup };
}

async function drain(iter) {
  const out = [];
  for await (const x of iter) out.push(x);
  return out;
}

test("waterfall 拦截器：深冻结 options、只调用一次 next()、保留 return/throw/错误与其他中间件，非 codex 直通", async () => {
  const ctx = createMockWaterfallCtx();
  const interceptor = createCodexMediaInterceptor();
  const dispose = interceptor.register(ctx);
  try {
    let middlewareSawReturn = false;
    let nextCallCount = 0;
    const seenStores = [];

    ctx.on("llm/stream", (_options, next) => {
      const inner = next();
      return {
        [Symbol.asyncIterator]() {
          const it = inner[Symbol.asyncIterator]();
          return {
            next: () => it.next(),
            return: (v) => {
              middlewareSawReturn = true;
              return it.return ? it.return(v) : Promise.resolve({ done: true, value: v });
            },
            throw: (e) => (it.throw ? it.throw(e) : Promise.reject(e))
          };
        }
      };
    });

    const wav = makePcm16Mono16kWav(0.2);
    const frozenOpts = deepFreeze({
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_wf",
      messages: [
        {
          id: "m1",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(wav), name: "a.wav", bytes: wav.length } }]
        }
      ]
    });

    const stream = ctx.waterfall("llm/stream", frozenOpts, () => {
      nextCallCount += 1;
      seenStores.push(interceptor.getCurrent()?.sessionId);
      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            async next() {
              await Promise.resolve();
              seenStores.push(interceptor.getCurrent()?.sessionId);
              if (i++ === 0) return { value: { type: "text-delta", text: "ok" }, done: false };
              return { value: undefined, done: true };
            },
            async return(v) {
              seenStores.push(interceptor.getCurrent()?.sessionId);
              return { value: v, done: true };
            },
            async throw(err) {
              seenStores.push(interceptor.getCurrent()?.sessionId);
              throw err;
            }
          };
        }
      };
    });

    const it = stream[Symbol.asyncIterator]();
    const first = await it.next();
    assert.deepEqual(first.value, { type: "text-delta", text: "ok" });
    await it.return();
    assert.equal(nextCallCount, 1);
    assert.equal(middlewareSawReturn, true);
    assert.deepEqual(seenStores, ["s_wf", "s_wf", "s_wf"]);

    // 验证 throw 透传且 ALS 上下文保留
    const throwStream = ctx.waterfall("llm/stream", frozenOpts, () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() { return { value: "x", done: false }; },
          async throw(err) {
            assert.equal(interceptor.getCurrent()?.sessionId, "s_wf");
            throw err;
          }
        };
      }
    }));
    await assert.rejects(() => throwStream[Symbol.asyncIterator]().throw(new Error("boom")), /boom/);

    // 非 codex 提供方完全直通，不挂载 ALS
    let nonCodexStore = "sentinel";
    const nonCodexStream = ctx.waterfall("llm/stream", {
      provider: "claude-code",
      sessionId: "s_other",
      messages: [
        {
          id: "m2",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(wav), name: "a.wav", bytes: wav.length } }]
        }
      ]
    }, () => {
      nonCodexStore = interceptor.getCurrent();
      return (async function* () { yield "plain"; })();
    });
    assert.deepEqual(await drain(nonCodexStream), ["plain"]);
    assert.equal(nonCodexStore, null);
  } finally {
    dispose();
  }
});

test("只原声媒体回合：移除投影句柄、无假文本、WAV 16k mono PCM16 原样直传并在结束后清理私有目录", async () => {
  const wav = makePcm16Mono16kWav(0.5);
  const attId = sha256Id(wav);
  let stagedDir = "";
  let stagedBytes = null;
  let stagedMode = 0;

  const harness = await createTestHarness({
    attachments: {
      readFileStream: (ref, _sig) => {
        assert.equal(ref.attachmentId, attId);
        return makeAsyncByteStream(wav, 1024);
      }
    },
    onRunTurn: async (params) => {
      assert.equal(params.prompt, "", "纯音频回合不应拼接假文本或投影路径");
      assert.equal(params.stagedImages.length, 0);
      assert.equal(params.stagedAudio.length, 1);
      const audioPath = params.stagedAudio[0];
      assert.equal(path.basename(audioPath).includes("秘密录音"), false, "临时文件名不得包含用户输入");
      stagedDir = path.dirname(audioPath);
      stagedMode = fs.statSync(stagedDir).mode & 0o777;
      stagedBytes = fs.readFileSync(audioPath);
      params.recording.push({ kind: "text-delta", text: "听完了" });
      params.recording.finish();
      return { threadId: "thr_wav", ok: true };
    }
  });

  try {
    const raw = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "sess_audio_only",
      messages: [
        {
          id: "u1",
          role: "user",
          source: { kind: "user" },
          content: [
            { type: "file", attachment: { attachmentId: attId, name: "秘密录音.wav", bytes: wav.length } }
          ]
        }
      ]
    };
    const projected = {
      ...raw,
      messages: [
        {
          ...raw.messages[0],
          content: [{ type: "text", text: "/dsh/attachments/projected/秘密录音.wav" }]
        }
      ]
    };

    const chunks = await harness.runWaterfall(raw, projected);
    assert.equal(chunks[chunks.length - 1].reason.kind, "stop");
    assert.equal(stagedMode, 0o700);
    assert.equal(Buffer.compare(stagedBytes, wav), 0, "16k mono PCM16 WAV 必须原样字节不变");
    assert.equal(inspectWavBuffer(stagedBytes).isPcm16Mono16k, true);
    assert.equal(fs.existsSync(stagedDir), false, "回合完成后必须删除私有临时目录");
  } finally {
    harness.cleanup();
  }
});

test("混发（文本 + 普通文件 + 原声 + 图片）：保留普通文件文字与正文、移除媒体句柄、兼容 readImage({data})", async () => {
  const wav = makePcm16Mono16kWav(0.3);
  const png = makeMinimalPng();
  const wavId = sha256Id(wav);
  const pngId = sha256Id(png);
  let seenReadImageSignal = false;

  const harness = await createTestHarness({
    attachments: {
      readFileStream: (ref) => makeWebByteStream(ref.attachmentId === wavId ? wav : Buffer.alloc(0), 512),
      readImage: async (_ref, sig) => {
        seenReadImageSignal = Boolean(sig);
        return { data: new Uint8Array(png) };
      }
    }
  });

  try {
    const raw = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "sess_mix",
      messages: [
        {
          id: "u_mix",
          role: "user",
          source: { kind: "user" },
          content: [
            { type: "text", text: "请对照这份说明听语音并看图" },
            { type: "file", attachment: { attachmentId: sha256Id(Buffer.from("readme")), name: "notes.txt", bytes: 6 } },
            { type: "file", attachment: { attachmentId: wavId, name: "voice.wav", bytes: wav.length } },
            { type: "image", attachment: { attachmentId: pngId, name: "photo.png", mediaType: "image/png", bytes: png.length } }
          ]
        }
      ]
    };
    const projected = {
      ...raw,
      messages: [
        {
          ...raw.messages[0],
          content: [
            { type: "text", text: "请对照这份说明听语音并看图" },
            { type: "text", text: "[普通文件: /dsh/files/notes.txt]" },
            { type: "text", text: "[已投影音频路径: /dsh/files/voice.wav]" },
            { type: "image", attachment: raw.messages[0].content[3].attachment }
          ]
        }
      ]
    };

    const chunks = await harness.runWaterfall(raw, projected);
    assert.equal(chunks[chunks.length - 1].reason.kind, "stop");
    assert.equal(seenReadImageSignal, true);
    const turn = harness.capturedTurns[0];
    assert.ok(turn.prompt.includes("请对照这份说明听语音并看图"));
    assert.ok(turn.prompt.includes("[普通文件: /dsh/files/notes.txt]"), "必须保留普通文件的投影文字");
    assert.equal(turn.prompt.includes("voice.wav"), false, "必须移除已转原生音频的投影句柄");
    assert.equal(turn.stagedAudio.length, 1);
    assert.equal(turn.stagedImages.length, 1);
  } finally {
    harness.cleanup();
  }
});

test("能力门禁：CodexDriver.probe 保留 audio，OmniAdapter 仅向宿主暴露支持类型，非 audio 模型明确报错不降级路径", async () => {
  const wav = makePcm16Mono16kWav(0.2);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-cap-"));
  const driver = new CodexDriver({
    getConfig: () => ({ codexEnabled: true }),
    quotaStore: new QuotaStore(stateDir),
    approvalBridge: new ApprovalBridge({ getConfig: () => ({ approvalMode: "strict" }) }),
    execFileFn: async () => ({ stdout: "codex-cli 0.177.1\n" }),
    spawnFn: () =>
      createFakeCodexChild((msg, child) => {
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.1" } }) + "\n");
        } else if (msg.method === "getAuthStatus") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { authMethod: "chatgpt" } }) + "\n");
        } else if (msg.method === "model/list") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                data: [
                  { id: "gpt-audio-1", displayName: "Audio Model", inputModalities: ["text", "image", "audio"] },
                  { id: "gpt-text-img-1", displayName: "No Audio Model", inputModalities: ["text", "image"] },
                  { id: "gpt-default-mod", displayName: "Default Mod", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }
                ]
              }
            }) + "\n"
          );
        } else {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [] } }) + "\n");
        }
      })
  });

  try {
    const probe = await driver.probe();
    const audioModel = probe.models.find((m) => m.id === "gpt-audio-1");
    const noAudioModel = probe.models.find((m) => m.id === "gpt-text-img-1");
    const defaultModel = probe.models.find((m) => m.id === "gpt-default-mod");
    assert.equal(audioModel.supportsAudio, true);
    assert.ok(audioModel.inputModalities.includes("audio"));
    assert.equal(noAudioModel.supportsAudio, false);
    assert.equal(defaultModel.supportsAudio, false, "未声明 inputModalities 时不得硬编码支持 audio");

    const harness = await createTestHarness({
      models: probe.models,
      attachments: {
        readFileStream: () => makeAsyncByteStream(wav)
      }
    });
    try {
      const hostModels = await harness.adapter.listModels("codex");
      const hostAudio = hostModels.find((m) => m.id === "gpt-audio-1");
      assert.deepEqual(hostAudio.inputModalities, ["text", "image"], "宿主 model 仅公开支持的类型");

      const resolved = await harness.adapter.resolveModel("codex", "gpt-audio-1");
      assert.deepEqual(resolved.inputModalities, ["text", "image"]);

      const raw = {
        provider: "codex",
        model: "gpt-text-img-1",
        sessionId: "s_no_audio",
        messages: [
          {
            id: "u_na",
            role: "user",
            source: { kind: "user" },
            content: [{ type: "file", attachment: { attachmentId: sha256Id(wav), name: "voice.wav", bytes: wav.length } }]
          }
        ]
      };
      const projected = {
        ...raw,
        messages: [{ ...raw.messages[0], content: [{ type: "text", text: "/projected/voice.wav" }] }]
      };
      const chunks = await harness.runWaterfall(raw, projected);
      const fin = chunks[chunks.length - 1];
      assert.equal(fin.reason.kind, "error");
      assert.equal(fin.reason.failure.code, "AUDIO_NOT_SUPPORTED");
      assert.match(fin.reason.failure.message, /未声明支持原声输入/);
      assert.equal(harness.capturedTurns.length, 0, "不得悄悄降级为发送路径");
    } finally {
      harness.cleanup();
    }
  } finally {
    await driver.dispose();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("音频转码安全参数：mp3 调用受控 ffmpeg，无 shell、强制 demuxer 与 protocol_whitelist", async () => {
  const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb]);
  const outWav = makePcm16Mono16kWav(1.0);
  const { spawnFn, calls } = createFakeFfmpegSpawn(({ args, child }) => {
    const hasOutput = args[args.length - 1].endsWith(".wav");
    if (!hasOutput) {
      child.stderr.write("Duration: 00:00:01.00, start: 0.000000\n  Stream #0:0: Audio: mp3, 44100 Hz\n");
      child.emit("close", 1, null);
      return;
    }
    fs.writeFileSync(args[args.length - 1], outWav);
    child.emit("close", 0, null);
  });

  const harness = await createTestHarness({
    config: { ffmpegBin: "/mock/bin/ffmpeg" },
    ffmpegSpawnFn: spawnFn,
    attachments: { readFileStream: () => makeAsyncByteStream(mp3Bytes) }
  });

  try {
    const raw = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_mp3",
      messages: [
        {
          id: "u_mp3",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(mp3Bytes), name: "客户语音$(id).mp3", bytes: mp3Bytes.length } }]
        }
      ]
    };
    const projected = {
      ...raw,
      messages: [{ ...raw.messages[0], content: [{ type: "text", text: "/proj/客户语音.mp3" }] }]
    };

    const chunks = await harness.runWaterfall(raw, projected);
    assert.equal(chunks[chunks.length - 1].reason.kind, "stop");
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.opts.shell, false);
      const pwIdx = call.args.indexOf("-protocol_whitelist");
      assert.equal(call.args[pwIdx + 1], "file");
      const fwIdx = call.args.indexOf("-format_whitelist");
      assert.equal(call.args[fwIdx + 1], "mp3");
      const fIdx = call.args.indexOf("-f");
      assert.equal(call.args[fIdx + 1], "mp3");
      assert.equal(call.args.some((a) => a.includes("客户语音")), false);
    }
  } finally {
    harness.cleanup();
  }
});

test("带声视频与静音视频：显式标记抽帧+音轨与采样间隔，静音明示无音轨，非 audio 模型拒绝带声视频", async () => {
  const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const extractedWav = makePcm16Mono16kWav(4);
  const jpg = makeMinimalJpeg();

  // 1. 带声视频
  const soundMock = createFakeFfmpegSpawn(({ args, child }) => {
    const out = args[args.length - 1];
    if (out.endsWith(".wav")) {
      fs.writeFileSync(out, extractedWav);
      child.emit("close", 0, null);
      return;
    }
    if (out.includes("%03d.jpg")) {
      const dir = path.dirname(out);
      const prefix = path.basename(out).replace("%03d.jpg", "");
      for (const n of ["001", "002", "003", "004"]) {
        fs.writeFileSync(path.join(dir, `${prefix}${n}.jpg`), jpg);
      }
      child.emit("close", 0, null);
      return;
    }
    child.stderr.write("Duration: 00:00:04.00\n  Stream #0:0: Video: h264\n  Stream #0:1: Audio: aac\n");
    child.emit("close", 1, null);
  });

  const h1 = await createTestHarness({
    config: { ffmpegBin: "/mock/bin/ffmpeg" },
    ffmpegSpawnFn: soundMock.spawnFn,
    attachments: { readFileStream: () => makeAsyncByteStream(fakeMp4) }
  });
  try {
    const raw = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_vid_sound",
      messages: [
        {
          id: "u_vs",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(fakeMp4), name: "demo.mp4", bytes: fakeMp4.length } }]
        }
      ]
    };
    const projected = {
      ...raw,
      messages: [{ ...raw.messages[0], content: [{ type: "text", text: "/proj/demo.mp4" }] }]
    };
    const chunks = await h1.runWaterfall(raw, projected);
    assert.equal(chunks[chunks.length - 1].reason.kind, "stop");
    const turn = h1.capturedTurns[0];
    assert.equal(turn.stagedAudio.length, 1);
    assert.equal(turn.stagedImages.length, 4);
    assert.match(turn.prompt, /抽帧\+音轨，非原生整段视频/);
    assert.match(turn.prompt, /采样间隔 1s/);
    // 验证 mov 解复用器禁用 drefs / 绝对路径
    assert.ok(soundMock.calls[0].args.includes("-enable_drefs"));
    assert.ok(soundMock.calls[0].args.includes("-use_absolute_path"));
    assert.ok(soundMock.calls.some(({ args }) => args.includes("-fs")));
    const sampling = soundMock.calls.find(({ args }) => args.includes("-vf")).args;
    assert.match(sampling[sampling.indexOf("-vf") + 1], /round=up/);
    assert.ok(sampling.includes("-frames:v"));
  } finally {
    h1.cleanup();
  }

  // 2. 非 audio 模型发送带声视频 -> 必须报错拒绝，不得忽略音轨
  const hNoAudio = await createTestHarness({
    models: [{ provider: "codex", id: "gpt-img-only", name: "Img Only", inputModalities: ["text", "image"], supportsAudio: false, supportsImage: true }],
    config: { ffmpegBin: "/mock/bin/ffmpeg" },
    ffmpegSpawnFn: soundMock.spawnFn,
    attachments: { readFileStream: () => makeAsyncByteStream(fakeMp4) }
  });
  try {
    const raw = {
      provider: "codex",
      model: "gpt-img-only",
      sessionId: "s_vid_reject",
      messages: [
        {
          id: "u_vr",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(fakeMp4), name: "demo.mp4", bytes: fakeMp4.length } }]
        }
      ]
    };
    const projected = { ...raw, messages: [{ ...raw.messages[0], content: [{ type: "text", text: "/proj/demo.mp4" }] }] };
    const chunks = await hNoAudio.runWaterfall(raw, projected);
    assert.equal(chunks[chunks.length - 1].reason.kind, "error");
    assert.equal(chunks[chunks.length - 1].reason.failure.code, "AUDIO_NOT_SUPPORTED");
    assert.equal(hNoAudio.capturedTurns.length, 0);
  } finally {
    hNoAudio.cleanup();
  }

  // 3. 静音视频 -> 仅抽帧并明示静音无音轨
  const silentMock = createFakeFfmpegSpawn(({ args, child }) => {
    const out = args[args.length - 1];
    if (out.includes("%03d.jpg")) {
      const dir = path.dirname(out);
      const prefix = path.basename(out).replace("%03d.jpg", "");
      fs.writeFileSync(path.join(dir, `${prefix}001.jpg`), jpg);
      fs.writeFileSync(path.join(dir, `${prefix}002.jpg`), jpg);
      child.emit("close", 0, null);
      return;
    }
    child.stderr.write("Duration: 00:00:02.00\n  Stream #0:0: Video: vp9\n");
    child.emit("close", 1, null);
  });
  const hSilent = await createTestHarness({
    models: [{ provider: "codex", id: "gpt-img-only", name: "Img Only", inputModalities: ["text", "image"], supportsAudio: false, supportsImage: true }],
    config: { ffmpegBin: "/mock/bin/ffmpeg" },
    ffmpegSpawnFn: silentMock.spawnFn,
    attachments: { readFileStream: () => makeAsyncByteStream(fakeMp4) }
  });
  try {
    const raw = {
      provider: "codex",
      model: "gpt-img-only",
      sessionId: "s_vid_silent",
      messages: [
        {
          id: "u_sil",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(fakeMp4), name: "silent.webm", bytes: fakeMp4.length } }]
        }
      ]
    };
    const projected = { ...raw, messages: [{ ...raw.messages[0], content: [{ type: "text", text: "/proj/silent.webm" }] }] };
    const chunks = await hSilent.runWaterfall(raw, projected);
    assert.equal(chunks[chunks.length - 1].reason.kind, "stop");
    assert.equal(hSilent.capturedTurns[0].stagedAudio.length, 0);
    assert.equal(hSilent.capturedTurns[0].stagedImages.length, 2);
    assert.match(hSilent.capturedTurns[0].prompt, /静音（无音轨）/);
    assert.match(hSilent.capturedTurns[0].prompt, /非原生整段视频/);
  } finally {
    hSilent.cleanup();
  }
});

test("安全与完整性校验：冒充 path、坏 attachmentId、SHA-256/字节数不匹配、伪装播放列表、超 50MiB 与超时长", async () => {
  const wav = makePcm16Mono16kWav(0.2);
  const wrongBytes = Buffer.from(wav);
  wrongBytes[wrongBytes.length - 1] ^= 0xff;
  const playlist = Buffer.from("#EXTM3U\nhttp://evil.example/a.ts\n", "utf8");
  const tooLongWav = makePcm16Mono16kWav(MAX_AUDIO_DURATION_SEC + 1);
  const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

  const longVideoMock = createFakeFfmpegSpawn(({ child }) => {
    child.stderr.write(`Duration: 00:01:${String(MAX_VIDEO_DURATION_SEC - 60 + 5).padStart(2, "0")}.00\n  Stream #0:0: Video: h264\n`);
    child.emit("close", 1, null);
  });

  const harness = await createTestHarness({
    config: { ffmpegBin: "/mock/bin/ffmpeg" },
    ffmpegSpawnFn: longVideoMock.spawnFn,
    attachments: {
      readFileStream: (ref) => {
        if (ref.name === "tampered.wav") return makeAsyncByteStream(wrongBytes);
        if (ref.name === "playlist.mp3") return makeAsyncByteStream(playlist);
        if (ref.name === "long.wav") return makeAsyncByteStream(tooLongWav);
        if (ref.name === "long.mp4") return makeAsyncByteStream(fakeMp4);
        return makeAsyncByteStream(wav);
      }
    }
  });

  try {
    const cases = [
      {
        label: "冒充 path",
        att: { attachmentId: sha256Id(wav), path: "/etc/passwd", name: "a.wav", bytes: wav.length },
        code: "PATH_SPOOF_REJECTED"
      },
      {
        label: "无效 attachmentId",
        att: { attachmentId: "sha256:../secret", name: "a.wav", bytes: wav.length },
        code: "INVALID_ATTACHMENT_ID"
      },
      {
        label: "SHA-256 不匹配",
        att: { attachmentId: sha256Id(wav), name: "tampered.wav", bytes: wav.length },
        code: "ATTACHMENT_HASH_MISMATCH"
      },
      {
        label: "字节数不匹配",
        att: { attachmentId: sha256Id(wav), name: "size.wav", bytes: wav.length + 10 },
        code: "ATTACHMENT_SIZE_MISMATCH"
      },
      {
        label: "超过 50MiB",
        att: { attachmentId: sha256Id(wav), name: "huge.wav", bytes: MAX_MEDIA_FILE_BYTES + 1 },
        code: "MEDIA_TOO_LARGE"
      },
      {
        label: "伪装播放列表",
        att: { attachmentId: sha256Id(playlist), name: "playlist.mp3", bytes: playlist.length },
        code: "UNSAFE_MEDIA_FORMAT"
      },
      {
        label: "音频超时长不暗中截断",
        att: { attachmentId: sha256Id(tooLongWav), name: "long.wav", bytes: tooLongWav.length },
        code: "AUDIO_DURATION_EXCEEDED"
      },
      {
        label: "视频超时长不暗中截断",
        att: { attachmentId: sha256Id(fakeMp4), name: "long.mp4", bytes: fakeMp4.length },
        code: "VIDEO_DURATION_EXCEEDED"
      }
    ];

    for (const c of cases) {
      const raw = {
        provider: "codex",
        model: "gpt-audio-test",
        sessionId: `s_err_${c.code}`,
        messages: [
          { id: `m_${c.code}`, role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: c.att }] }
        ]
      };
      const projected = { ...raw, messages: [{ ...raw.messages[0], content: [{ type: "text", text: `/proj/${c.att.name}` }] }] };
      const chunks = await harness.runWaterfall(raw, projected);
      const fin = chunks[chunks.length - 1];
      assert.equal(fin.reason.kind, "error", `${c.label} 应当返回错误`);
      assert.equal(fin.reason.failure.code, c.code, `${c.label} 错误码应为 ${c.code}`);
    }
    assert.equal(harness.capturedTurns.length, 0);
  } finally {
    harness.cleanup();
  }
});

test("跳过历史/工具续接/session-title/辅助 purpose/伪路径，但允许真实用户媒体后的纯 system-reminder 尾", async () => {
  const wav = makePcm16Mono16kWav(0.2);
  const att = { attachmentId: sha256Id(wav), name: "old.wav", bytes: wav.length };
  let readCalls = 0;

  const harness = await createTestHarness({
    attachments: {
      readFileStream: () => {
        readCalls += 1;
        return makeAsyncByteStream(wav);
      }
    }
  });

  try {
    // 1. 历史媒体 -> 不重传
    await harness.runWaterfall({
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_hist",
      messages: [
        { id: "m1", role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: att }] },
        { id: "a1", role: "assistant", content: [{ type: "text", text: "收到" }] },
        { id: "m2", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "再说详细点" }] }
      ]
    });
    // 2. 工具续接 -> 不重传
    await harness.runWaterfall({
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_tool",
      messages: [
        { id: "m1", role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: att }] },
        { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "tc1", name: "read", arguments: "{}" }] },
        { id: "t1", role: "tool", content: [{ type: "tool-result", toolCallId: "tc1", output: "ok" }] }
      ]
    });
    // 3. 辅助 purpose -> 跳过
    await harness.runWaterfall({
      provider: "codex",
      model: "gpt-audio-test",
      purpose: "summary",
      sessionId: "s_aux",
      messages: [
        { id: "m1", role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: att }] }
      ]
    });
    // 4. 非 user source.kind -> 跳过
    await harness.runWaterfall({
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_src",
      messages: [
        { id: "m1", role: "user", source: { kind: "system" }, content: [{ type: "file", attachment: att }] }
      ]
    });
    // 5. 纯文本伪路径 -> 不解析为媒体
    await harness.runWaterfall({
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_fake_path",
      messages: [
        { id: "m1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "/tmp/secret.wav" }] }
      ]
    });
    assert.equal(readCalls, 0);

    // 6. 真实用户媒体消息 + 纯 <system-reminder> 尾 -> 正常捕获处理
    const rawRem = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_rem_tail",
      messages: [
        { id: "u_real", role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: att }] },
        { id: "rem_1", role: "user", source: { kind: "system" }, content: [{ type: "text", text: "<system-reminder>Time: 12:00</system-reminder>" }] }
      ]
    };
    const projRem = {
      ...rawRem,
      messages: [
        { ...rawRem.messages[0], content: [{ type: "text", text: "/proj/old.wav" }] },
        rawRem.messages[1]
      ]
    };
    const chunks = await harness.runWaterfall(rawRem, projRem);
    assert.equal(chunks[chunks.length - 1].reason.kind, "stop");
    assert.equal(readCalls, 1);
    assert.equal(harness.capturedTurns[harness.capturedTurns.length - 1].stagedAudio.length, 1);

    // 新驱动首次接手多轮会话，摘要不得再次拼入本轮的文件投影。
    const earlier = { id: "a_prev", role: "assistant", content: [{ type: "text", text: "已有上下文" }] };
    const withHistory = opts => ({ ...opts, sessionId: "new_history", purpose: "chat", messages: [earlier, ...opts.messages] });
    const followup = await harness.runWaterfall(withHistory(rawRem), withHistory(projRem));
    assert.equal(followup.at(-1).reason.kind, "stop");
    assert.equal(readCalls, 2);
    assert.match(harness.capturedTurns.at(-1).prompt, /已有上下文/);
    assert.doesNotMatch(harness.capturedTurns.at(-1).prompt, /proj\/old\.wav/);
  } finally {
    harness.cleanup();
  }
});

test("并发隔离与取消清理：双会话并发不串台，中途取消立即中止并删除私有临时目录", async () => {
  const wavA = makePcm16Mono16kWav(0.2);
  const wavB = makePcm16Mono16kWav(0.4);
  const idA = sha256Id(wavA);
  const idB = sha256Id(wavB);
  const seenBySession = {};
  const tempDirs = [];

  const harness = await createTestHarness({
    attachments: {
      readFileStream: (ref, _sig) => {
        if (ref.attachmentId === idA) return makeAsyncByteStream(wavA, 512, 10);
        return makeAsyncByteStream(wavB, 512, 2);
      }
    },
    onRunTurn: async (params) => {
      tempDirs.push(path.dirname(params.stagedAudio[0]));
      seenBySession[params.sessionId] = fs.readFileSync(params.stagedAudio[0]).length;
      params.recording.push({ kind: "text-delta", text: params.sessionId });
      params.recording.finish();
      return { threadId: `thr_${params.sessionId}`, ok: true };
    }
  });

  try {
    const mk = (sid, buf, id, name) => {
      const raw = {
        provider: "codex",
        model: "gpt-audio-test",
        sessionId: sid,
        messages: [{ id: `m_${sid}`, role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: { attachmentId: id, name, bytes: buf.length } }] }]
      };
      const proj = { ...raw, messages: [{ ...raw.messages[0], content: [{ type: "text", text: `/proj/${name}` }] }] };
      return { raw, proj };
    };
    const a = mk("sess_A", wavA, idA, "a.wav");
    const b = mk("sess_B", wavB, idB, "b.wav");
    await Promise.all([
      harness.runWaterfall(a.raw, a.proj),
      harness.runWaterfall(b.raw, b.proj)
    ]);
    assert.equal(seenBySession.sess_A, wavA.length);
    assert.equal(seenBySession.sess_B, wavB.length);
    for (const td of tempDirs) {
      assert.equal(fs.existsSync(td), false);
    }

    // 测试取消信号中止转码/读取并清理临时目录
    const ac = new AbortController();
    const cancelChunks = [];
    const rawCancel = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "sess_cancel",
      signal: ac.signal,
      messages: [{ id: "mc", role: "user", source: { kind: "user" }, content: [{ type: "file", attachment: { attachmentId: idA, name: "a.wav", bytes: wavA.length } }] }]
    };
    const projCancel = { ...rawCancel, messages: [{ ...rawCancel.messages[0], content: [{ type: "text", text: "/proj/a.wav" }] }] };
    setTimeout(() => ac.abort(), 5);
    const stream = harness.ctx.waterfall("llm/stream", rawCancel, () => harness.adapter.stream(projCancel));
    for await (const ch of stream) cancelChunks.push(ch);
    assert.equal(cancelChunks[cancelChunks.length - 1].reason.kind, "aborted");
  } finally {
    harness.cleanup();
  }
});

test("端到端 CodexDriver JSON-RPC：turn/start.input 真实携带 localAudio 与 localImage，非 audio 模型防御拦截", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-e2e-"));
  const wavPath = path.join(stateDir, "sample.wav");
  const imgPath = path.join(stateDir, "sample.png");
  fs.writeFileSync(wavPath, makePcm16Mono16kWav(0.2));
  fs.writeFileSync(imgPath, makeMinimalPng());

  let capturedTurnInput = null;
  const driver = new CodexDriver({
    getConfig: () => ({ codexEnabled: true }),
    quotaStore: new QuotaStore(stateDir),
    approvalBridge: new ApprovalBridge({ getConfig: () => ({ approvalMode: "strict" }) }),
    execFileFn: async () => ({ stdout: "codex-cli 0.177.1\n" }),
    spawnFn: () =>
      createFakeCodexChild((msg, child) => {
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.1" } }) + "\n");
        } else if (msg.method === "getAuthStatus") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { authMethod: "chatgpt" } }) + "\n");
        } else if (msg.method === "model/list") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                data: [
                  { id: "gpt-audio-live", displayName: "Audio Live", inputModalities: ["text", "image", "audio"] },
                  { id: "gpt-no-audio", displayName: "No Audio", inputModalities: ["text", "image"] }
                ]
              }
            }) + "\n"
          );
        } else if (msg.method === "thread/start") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_media_e2e" } } }) + "\n");
        } else if (msg.method === "turn/start") {
          capturedTurnInput = msg.params.input;
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_e2e" } } }) + "\n");
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_media_e2e", delta: "听到了。" } }) + "\n");
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_media_e2e", turn: { id: "turn_e2e", status: "completed" } } }) + "\n");
        } else {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [] } }) + "\n");
        }
      })
  });

  try {
    await driver.probe();

    // 媒体-only（无 prompt）发送 localImage + localAudio
    const rec = new RunRecording({ driverId: "codex", model: "gpt-audio-live", sessionId: "s_e2e", cwd: stateDir });
    const res = await driver.runTurn({
      recording: rec,
      sessionId: "s_e2e",
      model: "gpt-audio-live",
      prompt: "",
      stagedImages: [imgPath],
      stagedAudio: [wavPath],
      cwd: stateDir
    });
    assert.equal(res.ok, true);
    assert.deepEqual(capturedTurnInput, [
      { type: "localImage", path: imgPath },
      { type: "localAudio", path: wavPath }
    ]);

    // 防御性拦截：非 audio 模型直接调用 runTurn 传 stagedAudio
    const recBlocked = new RunRecording({ driverId: "codex", model: "gpt-no-audio", sessionId: "s_blk", cwd: stateDir });
    const blocked = await driver.runTurn({
      recording: recBlocked,
      sessionId: "s_blk",
      model: "gpt-no-audio",
      prompt: "听一下",
      stagedAudio: [wavPath],
      cwd: stateDir
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, "AUDIO_NOT_SUPPORTED");
  } finally {
    await driver.dispose();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("缺失本地 ffmpeg 时明确返回中文错误，不伪装看过视频或音频", async () => {
  const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
  const missingSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {};
    queueMicrotask(() => {
      const err = new Error("spawn ENOENT");
      err.code = "ENOENT";
      child.emit("error", err);
    });
    return child;
  };
  const harness = await createTestHarness({
    config: { ffmpegBin: "/nonexistent/ffmpeg-missing" },
    ffmpegSpawnFn: missingSpawn,
    attachments: { readFileStream: () => makeAsyncByteStream(mp3Bytes) }
  });
  try {
    const raw = {
      provider: "codex",
      model: "gpt-audio-test",
      sessionId: "s_no_ffmpeg",
      messages: [
        {
          id: "u_nf",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "file", attachment: { attachmentId: sha256Id(mp3Bytes), name: "a.mp3", bytes: mp3Bytes.length } }]
        }
      ]
    };
    const projected = { ...raw, messages: [{ ...raw.messages[0], content: [{ type: "text", text: "/proj/a.mp3" }] }] };
    const chunks = await harness.runWaterfall(raw, projected);
    const fin = chunks[chunks.length - 1];
    assert.equal(fin.reason.kind, "error");
    assert.match(fin.reason.failure.message, /ffmpeg/);
    assert.equal(harness.capturedTurns.length, 0);
  } finally {
    harness.cleanup();
  }
});
