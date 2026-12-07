import { AudioCapture } from './audioCapture'
import type { MicInput } from './micChoice'

const PERMISSION_MS = 10_000
const OPEN_MS = 3_000
const SAMPLE_TIMEOUT_MS = 2_500 // also bounds a suspended context or a stalled driver

// getUserMedia cannot be cancelled. A grant after the caller has stopped waiting
// still belongs to us: dispose of it without ever connecting it to Web Audio.
async function bounded<T>(signal: AbortSignal, ms: number, start: () => Promise<T>, late?: (value: T) => void): Promise<T> {
  signal.throwIfAborted()
  let expired = false
  let cancel!: () => void
  let timer!: ReturnType<typeof setTimeout>
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => {
        expired = true
        reject(new Error('Microphone probe interrupted'))
      }
      timer = setTimeout(cancel, ms)
      signal.addEventListener('abort', cancel, { once: true })
      start().then(value => {
        if (expired) late?.(value)
        else resolve(value)
      }, reject)
    })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

const stopStream = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop())

async function open(signal: AbortSignal, id?: string): Promise<MediaStream | null> {
  try {
    return await bounded(signal, id ? OPEN_MS : PERMISSION_MS, () => navigator.mediaDevices.getUserMedia({
      audio: id ? { deviceId: { exact: id } } : true,
    }), stopStream)
  } catch (error) {
    // Only skip a missing/busy device. A denied or outstanding permission
    // prompt must end the probe rather than trigger another getUserMedia call.
    signal.throwIfAborted()
    const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined
    if (name === 'NotFoundError' || name === 'NotReadableError' || (id && name === 'OverconstrainedError')) return null
    throw error
  }
}

type Frame = { rms: number; clipped: boolean; hiss: boolean }

function measure(pcm: Float32Array, rate: number): Frame {
  let sum = 0, squares = 0, rails = 0, crossings = 0
  for (let i = 0; i < pcm.length; i++) {
    const x = pcm[i]
    sum += x
    squares += x * x
    if (Math.abs(x) >= 0.98) rails++
    if (i && (x < 0) !== (pcm[i - 1] < 0)) crossings++
  }
  const n = pcm.length
  return {
    rms: Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2)), // ignore DC offsets
    clipped: rails / n > 0.005,
    hiss: crossings * rate / (2 * n) > 3_500,
  }
}

function score(frames: Frame[]): number {
  if (frames.filter(f => f.clipped).length > frames.length * 0.05) return 0
  // The speaker is asked to talk. Look for sustained energy *above* the room
  // floor, not a steady fan, a single tap, or high-frequency mic hiss.
  const levels = frames.map(f => f.rms).sort((a, b) => a - b)
  const floor = levels[Math.floor(levels.length * 0.15)]
  if (floor >= 0.05) return 0 // At the VAD's maximum threshold, even pauses register as speech.
  const threshold = Math.max(0.008, floor * 1.5)
  let active = 0, run = 0, longest = 0, strength = 0
  for (const frame of frames) {
    if (!frame.clipped && !frame.hiss && frame.rms >= threshold) {
      active++
      longest = Math.max(longest, ++run)
      strength += Math.min(0.15, frame.rms - floor) / Math.max(0.008, floor) // reward contrast, not gain alone
    } else {
      run = 0
    }
  }
  return active >= frames.length * 0.25 && longest >= frames.length * 0.1 ? strength / frames.length : 0
}

async function sample(stream: MediaStream, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted()
  const ctx = new AudioContext()
  let source: MediaStreamAudioSourceNode | undefined
  let processor: ScriptProcessorNode | undefined
  try {
    source = ctx.createMediaStreamSource(stream)
    processor = ctx.createScriptProcessor(2048, 1, 1)
    const node = processor
    // As in AudioCapture, connect the processor to drive contiguous callbacks.
    // Leave its output silent. Only frame statistics survive each callback.
    const frames: Frame[] = []
    let samples = 0
    return await bounded(signal, SAMPLE_TIMEOUT_MS, () => new Promise<number>((resolve, reject) => {
      node.onaudioprocess = event => {
        try {
          const pcm = event.inputBuffer.getChannelData(0)
          frames.push(measure(pcm, ctx.sampleRate))
          samples += pcm.length
          if (samples >= ctx.sampleRate) resolve(score(frames))
        } catch (error) { reject(error) }
      }
      source!.connect(node)
      node.connect(ctx.destination)
      if (ctx.state === 'suspended') ctx.resume().catch(reject)
    }))
  } finally {
    if (processor) processor.onaudioprocess = null
    processor?.disconnect()
    source?.disconnect()
    void ctx.close().catch(() => {})
  }
}

export async function probeMicrophones(signal: AbortSignal, progress: (label: string) => void): Promise<MicInput | null> {
  try {
    const grant = await open(signal)
    let inputs: MicInput[]
    try {
      // Keep a successful grant alive for labels. If only the default failed,
      // enumeration can still expose usable physical device IDs.
      inputs = (await bounded(signal, OPEN_MS, () => AudioCapture.inventory())).inputs
    } finally { if (grant) stopStream(grant) }

    let best: MicInput | null = null
    let bestScore = 0, runnerUp = 0
    for (const mic of inputs) {
      signal.throwIfAborted()
      progress(mic.label)
      const stream = await open(signal, mic.id)
      if (!stream) continue
      try {
        const quality = await sample(stream, signal)
        if (quality > bestScore) {
          runnerUp = bestScore
          bestScore = quality
          best = mic
        } else runnerUp = Math.max(runnerUp, quality)
      } catch {
        // A broken or stalled audio graph need not disqualify another mic.
        signal.throwIfAborted()
      } finally {
        stopStream(stream)
      }
    }
    return !signal.aborted && bestScore > runnerUp * 1.1 ? best : null
  } catch {
    return null
  }
}
