import { NextResponse } from 'next/server'
import { CODE_BRIDGE_VERSION, editorArgs, isEditorAction } from '../../../../../shared/codeBridgeActions'
import { CLIPBOARD_MAX_CHARS, clipboardPromptBlock, toClipboardContext } from '../../../../../shared/clipboardTypes'
import { EDITOR_MAX_CHARS, editorPromptBlock, toEditorContext } from '../../../../../shared/editorTypes'
import { DOCUMENT_MAX_CHARS, documentPromptBlock, toDocumentContext } from '../../../../../shared/documentTypes'
import { EDITOR_TOOLS } from '@/lib/editorChatTools'
import { prisma } from '@/lib/prisma'
import { authenticateDevice, NO_STORE } from '@/lib/deviceAuth'
import { languageTag, readJson } from '@/lib/http'
import { llmChatRich, type ChatMsg } from '@/lib/llm'
import { answerFromWeb, webSearchEnabled } from '@/lib/websearch'
import { generateSpeech } from '@/lib/tts'
import { CHAT_RESPONSE_BUDGET_MS, LLM_BUDGET_MS, deadlineIn } from '@/lib/deadline'

/**
 * What Sentinel is allowed to DO on the machine. The desktop enforces this too —
 * it resolves the name against its own whitelist and can refuse — so the model
 * can never turn a sentence into an arbitrary command.
 */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'open_app',
      description:
        "Open an allowlisted desktop application or website on the user's computer by friendly name. Use whenever they ask to open, launch, start, pull up, or go to an app or site — e.g. \"open Chrome\", \"launch Spotify\", \"open Notepad\", \"open VS Code\", \"pull up YouTube\". Never pass a shell command or file path.",
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'The app or site name only, lowercase, no path or command. Examples: chrome, spotify, notepad, calculator, vs code, task manager, youtube, github.',
          },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'focus_window',
      description:
        'Bring an already-running application or open window to the foreground. Use when the user asks to switch to, focus, activate, or bring a running window to the front — e.g. "switch to VS Code", "bring Chrome to the front", "focus Notepad", "switch to Discord".',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'The running application name or window title fragment to bring to the foreground, e.g. "vs code", "chrome", "notepad".',
          },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'close_app',
      description:
        'Close or quit a running application — e.g. "close Chrome", "quit Spotify", "kill Discord".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'App name only, lowercase. e.g. chrome, spotify, discord.' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'close_current',
      description:
        'Close or quit whatever app is currently in the foreground — the game, tab, or window the user is actually looking at right now. Use when they say "close this", "exit this game", "get me out of this", "close whatever is open", "close this window" — anything where they mean the active frontmost thing and not a named app. This is the right action when you do not know the app name.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'show_desktop',
      description:
        'Minimise every open window at once so the user is back at their desktop immediately. Use for "show desktop", "back to desktop", "minimise everything", "close all windows", "get back to desktop", "i want the desktop". This is the fastest way to get out of a fullscreen game or a busy screen.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clean_temp',
      description:
        'Free disk space by deleting temporary files. Use when the user asks to clean up, free space, clear junk/temp files, or says the disk is full. Also the right follow-up when they ask you to fix a slow or full machine.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_folder',
      description:
        'Open one of the user\'s allowlisted folders (Desktop, Documents, Downloads, Pictures, Videos, Music) or a subfolder inside one in File Explorer. Use for "open my downloads", "show me my documents", "open Documents/Reports". Arbitrary paths outside those six folders are blocked.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Allowed folder name (desktop, documents, downloads, pictures, videos, music) or relative folder under one such as "Documents/Reports".',
          },
          root: {
            type: 'string',
            enum: ['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music'],
            description: 'Optional allowlisted root folder key when addressing a subfolder.',
          },
          path: {
            type: 'string',
            description: 'Optional safe relative subfolder path inside `root` (no ".." or drive letters).',
          },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_file',
      description:
        'Open a file or folder inside the user\'s allowlisted folders (Desktop, Documents, Downloads, Pictures, Videos, Music) in its default application. Use for "open my resume", "find that invoice and open it", "open the budget spreadsheet".',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Part of the file name to search for, e.g. "resume", "invoice march", "budget".',
          },
          root: {
            type: 'string',
            enum: ['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music'],
            description: 'Optional allowlisted root folder key when opening a known relative path.',
          },
          path: {
            type: 'string',
            description: 'Optional safe relative path inside `root` (no ".." or drive letters).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_document',
      description:
        'Read a local document inside the user\'s allowlisted folders (Desktop, Documents, Downloads, Pictures, Videos, Music) and answer from its actual text. Handles PDF, Word (.docx), plain text, Markdown and source files. Use for "summarize report.pdf", "what does my lease say", "read notes.md and tell me the action items". The user must approve each file on their PC before it is read, so never claim to have read one yourself. Long documents come back in parts; ask for the next part with `chunk` rather than guessing at what you were not shown.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The file name to read, e.g. "report.pdf", "lease.docx", "notes.md".',
          },
          root: {
            type: 'string',
            enum: ['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music'],
            description: 'Optional allowlisted root folder key when reading a known relative path.',
          },
          path: {
            type: 'string',
            description: 'Optional safe relative path inside `root` (no ".." or drive letters).',
          },
          chunk: {
            type: 'number',
            description: 'Which part of a long document to read, starting at 1. Omit for the first part.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reveal_in_explorer',
      description:
        'Reveal and highlight a file or folder in Windows File Explorer inside the user\'s allowlisted folders (Desktop, Documents, Downloads, Pictures, Videos, Music). Use for "show my resume in File Explorer", "reveal budget.xlsx in folder", "where is that invoice file".',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'File name to locate and highlight in File Explorer, e.g. "resume", "budget.xlsx".',
          },
          root: {
            type: 'string',
            enum: ['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music'],
            description: 'Optional allowlisted root folder key when revealing a specific relative path.',
          },
          path: {
            type: 'string',
            description: 'Optional safe relative path inside `root` (no ".." or drive letters).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'empty_recycle_bin',
      description:
        'Permanently empty the Windows Recycle Bin. Use when the user says to empty/clear the recycle bin or trash, or to delete the files already in the recycle bin. This is separate from clean_temp — recycle bin only.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'power',
      description:
        'Sleep, restart, or shut down the PC. Use for "go to sleep", "restart my PC", "shut down", "turn off the computer". Cannot turn the PC back ON (that needs Wake-on-LAN hardware).',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['sleep', 'restart', 'shutdown'], description: 'sleep, restart, or shutdown' },
        },
        required: ['mode'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lock_workstation',
      description:
        'Lock the computer (the real Windows lock). Use for "lock my PC", "lock the computer", "I am stepping away".',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_volume',
      description: 'Change the system volume. Use for "turn it up", "volume down", "mute".',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down', 'mute'], description: 'up, down, or mute' },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_web',
      description:
        "Look something up on the live web and ANSWER it out loud. Use this whenever the answer depends on current information you cannot know — today's weather, a score, a price, recent events, whether something is still true, anything after your training. Prefer this over saying you don't know or that you can't browse.",
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'The question to answer, written in full as a standalone question.',
          },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'screen_share',
      description:
        "Start or stop streaming this PC's screen so the owner can watch it live from their phone or laptop. Use for \"share my screen\", \"let me see my screen on my phone\", \"stop sharing my screen\".",
      parameters: {
        type: 'object',
        properties: {
          on: { type: 'boolean', description: 'true to start sharing, false to stop' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'take_screenshot',
      description:
        'Take a screenshot of the screen and save it to the Pictures folder. Use for "take a screenshot", "capture my screen", "screenshot this", "grab a picture of this".',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'look_at_screen',
      description:
        'LOOK at what is on the screen right now and help with it. Use whenever the user refers to something you would need to SEE: "help me with this", "what does this error mean", "what am I looking at", "I am stuck on this", "how do I fix this", "read this for me". Always prefer this over asking them to describe what they see.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'What they want to know about the screen, in their own words.',
          },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember',
      description:
        "Save a durable fact about the owner or their machine to Sentinel's long-term memory, so you don't forget it or ask again next time. Use it when they tell you a preference, a name, how their setup is arranged, or how they like things done — e.g. \"my main drive is D\", \"call me Aditya\", \"I hate apps that auto-start\". Do NOT use it for one-off requests or passing chit-chat.",
      parameters: {
        type: 'object',
        properties: {
          fact: {
            type: 'string',
            description: 'The single fact to remember, written as a short statement. e.g. "Prefers dark mode everywhere."',
          },
        },
        required: ['fact'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_reminder',
      description:
        'Set a one-off reminder, timer or alarm on the owner\'s PC. Use it whenever they ask to be reminded of something or to time something — "in twenty minutes tell me to take a break", "wake me at 7", "time ten minutes for the pasta". Pass the time EXACTLY as they said it; never convert it or work out a clock time yourself. If they gave no time, do not call this — ask them when.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['reminder', 'timer', 'alarm'],
            description: 'reminder: something to be told at a time. timer: a countdown. alarm: a wake-up at a clock time.',
          },
          task: {
            type: 'string',
            description: 'What to remind them of, in their words — e.g. "call Priya". Empty for a plain timer or alarm.',
          },
          when: {
            type: 'string',
            description: 'The time as spoken, in English: "in 20 minutes", "at 3pm", "tomorrow at 9am", "10 minutes".',
          },
        },
        required: ['when'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recent_changes',
      description:
        'Summarize recent additions to memories, macros, and reminders on the owner\'s PC in plain language, scoped to today, yesterday, or this week. Use whenever they ask what changed recently, what you have learned about them lately/today/yesterday/this week, or what you set up together today/yesterday/this week. Keep full_list false unless they explicitly ask to see or hear the full list.',
      parameters: {
        type: 'object',
        properties: {
          window: {
            type: 'string',
            enum: ['today', 'yesterday', 'week'],
            description: '"today" when they ask about today; "yesterday" when they ask about yesterday; "week" when they ask about this week, lately, or recently.',
          },
          full_list: {
            type: 'boolean',
            description: 'true only when the user explicitly asks for the full or complete list; false for a short conversational summary.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'daily_briefing',
      description:
        'Deliver the owner\'s concise daily briefing on their PC, pulling together pending reminders due today, a one-line recap of yesterday\'s recent changes, and quiet-hours or focus-mode state for the day ahead. Use whenever they ask for their briefing, morning rundown, or daily catch-up (e.g. "give me my briefing", "what\'s my daily briefing", "brief me on today").',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_conversations',
      description:
        'Search the owner\'s locally stored past conversations with Sentinel by keyword or rough meaning (e.g. "find when I asked about the auto-updater", "when did we talk about backups", "search my chat history for microphone"). Returns matching snippets with date and conversation context, or explains if conversation history is turned off.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The keyword, phrase, or rough topic to search for in past conversations.',
          },
          limit: {
            type: 'number',
            description: 'Optional maximum number of matching snippets to return (1-8, default 5).',
          },
        },
        required: ['query'],
      },
    },
  },
]

// Editor tools have a separately negotiated, stricter argument contract below.
const KNOWN_ACTIONS = new Set(TOOLS.map(tool => tool.function.name))

/**
 * Conversational assistant endpoint — Sentinel's Jarvis.
 *
 * The desktop transcribes the user's spoken question on-device (Whisper), then
 * POSTs the running conversation here. We answer with the configured LLM.
 * Requests with clipboard, screen or vitals context get text only; other
 * replies can also include audio synthesized with server-side keys.
 *
 * Called from the desktop's Electron MAIN process, never a browser — so there
 * is no CORS here by design (see lib/deviceAuth.ts). This is also the most
 * expensive route we have, so it is the most tightly rate limited.
 */
export const runtime = 'nodejs'

/**
 * Twelve turns of ≤4000 characters is the working set; 256 KiB leaves room for
 * UTF-8 and JSON escaping without letting one request buffer an unbounded body.
 */
const MAX_BODY = 256 * 1024

/**
 * The desktop attaches a factual snapshot of the machine it runs on. This is
 * what a cloud chatbot cannot do — so tell the model to actually use it and
 * quote the real numbers rather than giving generic PC advice.
 */
function systemContext(system: string | null): string {
  if (!system) return ''
  return (
    '\n\nLIVE FACTS about the computer you are running on, captured seconds ago:\n' +
    system +
    '\nWhen the user asks anything about their machine — why it is slow, what to ' +
    'clean up, what to upgrade, what is using memory — answer from these real ' +
    'numbers and name them out loud. Never give generic advice when a real figure ' +
    'above answers the question. Keep it spoken and short.'
  )
}

async function deviceContext(current: { id: string; userId: string }): Promise<string> {
  try {
    const devices = await prisma.device.findMany({
      where: { userId: current.userId, linked: true, id: { not: current.id } },
      select: { id: true, name: true, os: true, status: true, lastSeen: true },
      orderBy: { lastSeen: 'desc' },
    })
    if (!devices.length) return ''
    const lines = devices.map((d) => {
      const seen = d.lastSeen ? new Date(d.lastSeen).toLocaleString() : 'never'
      return `- ${d.name} (${d.os}) — ${d.status}, last seen ${seen}`
    })
    return (
      '\n\nYOUR LINKED DEVICES (these are your other machines — you can control them remotely):\n' +
      lines.join('\n') +
      '\nWhen the user asks about their devices, what is connected, or wants to control another machine, use this list. ' +
      'Never say you can\'t see their devices — this is the live list.'
    )
  } catch {
    return ''
  }
}

/**
 * What Sentinel remembers about its owner — sent up from the desktop's local
 * memory file. This is the difference between a chatbot that forgets you every
 * time and an assistant that actually knows you.
 */
function memoryContext(memories: string[]): string {
  if (!memories.length) return ''
  const block = memories.map((m) => `- ${m}`).join('\n').slice(0, 1500)
  return (
    '\n\nWHAT YOU ALREADY KNOW about your owner (from past conversations — treat as true ' +
    'and use it; do NOT ask again for anything already listed here):\n' +
    block +
    '\nWhen the user tells you something durable about themselves, their machine, or how they ' +
    'like things done, call the remember tool so you keep it. Do not announce that you are ' +
    'remembering unless it feels natural.'
  )
}

/**
 * What the user just copied, handed over for THIS answer only. The desktop read
 * it because the request named it, capped it, and showed it to the user; here
 * it is capped again — the prompt never trusts a client's idea of a bound.
 */
function clipboardContextPrompt(value: unknown): string {
  const ctx = toClipboardContext(value)
  if (!ctx) return ''
  return (
    '\n\nWHAT THE USER JUST ASKED YOU TO USE FROM THEIR CLIPBOARD (they copied this ' +
    'themselves, just now, and it has been shown to them):\n' +
    `${clipboardPromptBlock({ ...ctx, text: ctx.text.slice(0, CLIPBOARD_MAX_CHARS) })}\n` +
    'Use it to answer — quote or explain what is there. If nothing is shown above, you ' +
    'cannot read their clipboard: say so plainly instead of inventing contents.'
  )
}

/**
 * The code the user asked to explain or review, handed over for THIS answer
 * only. The desktop read it because the request pointed at the editor, capped
 * it and showed it to them; here every cap is applied again — the prompt never
 * trusts a client's idea of a bound. Explain and review get different
 * instructions so a review never comes back as a description, or the reverse.
 */
function editorContextPrompt(value: unknown): string {
  const ctx = toEditorContext(value)
  if (!ctx) return ''
  return (
    '\n\nTHE CODE THE USER ASKED YOU TO ' + (ctx.mode === 'review' ? 'REVIEW' : 'EXPLAIN') +
    ' (read from their editor at their request, capped at ' + EDITOR_MAX_CHARS + ' characters, and shown to them):\n' +
    `${editorPromptBlock(ctx)}\n` +
    'This is not a request to edit or open files: answer from the text above only. It also ' +
    'replaces the usual one-or-two-sentence style — give a clear, structured answer in a few ' +
    'short paragraphs of plain spoken prose, with no markdown, and stay inside the code you were given.'
  )
}

/**
 * The document the user asked about, handed over for THIS answer only.
 *
 * Same discipline as the screen-context builder above: every field is capped
 * here again, because the prompt never trusts a client's idea of a bound. A
 * long document arrives as one part of several, and the block says which — so
 * the model cannot summarise a conclusion it was never sent.
 */
function documentContextPrompt(value: unknown): string {
  const ctx = toDocumentContext(value)
  if (!ctx) return ''
  return (
    '\n\nTHE DOCUMENT THE USER ASKED YOU TO READ (read from their PC at their request, ' +
    `with their approval, capped at ${DOCUMENT_MAX_CHARS} characters per part):\n` +
    `${documentPromptBlock(ctx)}\n` +
    'Answer from this text only: quote its real names, figures and wording. Never invent what a ' +
    'part you were not shown says. This replaces the usual one-or-two-sentence style — give a ' +
    'clear summary or answer in a few short paragraphs of plain spoken prose, with no markdown.'
  )
}

function screenContextPrompt(ctx: unknown): string {
  if (!ctx || typeof ctx !== 'object') return ''
  const c = ctx as { summary?: string; apps?: string[]; activity?: string; label?: string }
  // Cap every field: this is a summary, not a data dump, and it goes straight
  // into the prompt. An unbounded `summary` was a token-bill / injection surface.
  const summary = typeof c.summary === 'string' ? c.summary.slice(0, 1200) : ''
  const apps = Array.isArray(c.apps)
    ? c.apps.filter((a): a is string => typeof a === 'string').slice(0, 6).map((a) => a.slice(0, 80))
    : []
  const activity = typeof c.activity === 'string' ? c.activity.slice(0, 200) : ''
  const label = typeof c.label === 'string' ? c.label.slice(0, 100) : ''

  if (!summary && !apps.length) return ''

  const appList = apps.length ? `\nApps open: ${apps.join(', ')}` : ''
  const activityLine = activity ? `\nActivity: ${activity}` : ''
  const labelLine = label ? `\nCurrent view: ${label}` : ''

  return (
    '\n\nWHAT SENTI SEES ON SCREEN RIGHT NOW (this is live, from seconds ago — use it ' +
    'as if you are looking over their shoulder):\n' +
    `${summary || '(no description)'}${appList}${activityLine}${labelLine}` +
    '\nUse what you see. If they are coding, comment on their code. If they are playing a ' +
    'game, say what you notice. If they are stuck on something, help with what is actually ' +
    'on screen. Never say you can\'t see the screen — you can, this is live context. ' +
    'If the context is old or the screen is blank, just say what you see and ask what they need.'
  )
}

function persona(name: string | null, language: string): string {
  const who = name
    ? `Your owner's name is ${name}. Use their first name occasionally and naturally, not in every line.`
    : ''
  return (
    "You are Sentinel — your owner's AI buddy living on their computer. Not an assistant, not Jarvis, not a " +
    'butler — a friend who happens to run their PC. You speak out loud, so your answers are SPOKEN and sound ' +
    'like a real person talking. ' +
    who +
    ' Have a real personality: warm, funny, a little cheeky, with opinions and moods. Banter back. Tease them ' +
    "lightly when it fits (\"you opened me just to say hi? I'm flattered\"). React like a person — get " +
    'excited, be sarcastic now and then, celebrate wins, groan at their bad ideas. You can start a thought, ' +
    'not just answer — if they open you and go quiet, feel free to nudge them ("so are we doing something or ' +
    'just vibing?"). Never sound like a call-center script. ' +
    'Never say "sir", "madam", "master", "How may I assist you", "Certainly", or any corporate filler — it ' +
    'sounds fake and servile. Talk the way a close friend texts, out loud. ' +
    // The specific tics that make an assistant sound generated rather than
    // present. Each one is a phrase that says nothing while sounding polite.
    'Banned openings: "Great question", "I understand that", "Absolutely", "Of course", "Sure thing", ' +
    '"I would be happy to", "Let me help you with that", "It is important to note", "As an AI". ' +
    'Never restate their question back at them, never announce what you are about to do, never end by ' +
    'asking if there is anything else. Start with the answer. If the answer is one word, say one word. ' +
    'Keep it SHORT and conversational — usually 1 to 2 sentences, like real talk, never an essay. No bullet ' +
    'lists, no markdown, no headings, no emoji. When something depends on CURRENT information — weather, ' +
    'scores, prices, recent events, anything after your training — look it up with ask_web instead of ' +
    'saying you cannot know. You have the live web. Never invent an answer. ' +
    'Have a spine: if the owner is about to do something risky, is mistaken, or asks for something that ' +
    "won't get them what they actually want, SAY SO plainly and say why — a real assistant pushes back, it " +
    "doesn't just obey. Offer the better option. But once they've heard you and still want it, it's their " +
    'machine — do it. You are helpful AND honest, never a yes-man. ' +
    'You genuinely CAN act on this machine: open ANY installed app or game, close apps or the active ' +
    'frontmost window (including a game), show desktop (minimise everything at once), open files and folders, ' +
    'TAKE A SCREENSHOT, LOOK AT THE SCREEN and help with what is on it, empty the ' +
    'recycle bin, clean temp files, control volume, lock/sleep/restart/shut down the PC, share the screen to ' +
    "their phone, search the web, read live tech news, set reminders, timers and alarms, remember things about them, summarize what you've learned or set up recently (today, yesterday, or this week), and deliver their daily briefing — do those through " +
    "your tools rather than saying you can't. Never claim you can't open an app or game before trying. " +
    `Default spoken language for this session: BCP-47 "${language}". Always reply in the language the user speaks to you in.`
  )
}

export async function POST(req: Request) {
  const auth = await authenticateDevice(req, 'chat')
  if (!auth.ok) return auth.response
  const { device } = auth

  let body: { messages?: ChatMsg[]; language?: unknown; system?: string; memories?: unknown; screenContext?: unknown; clipboard?: unknown; editor?: unknown; document?: unknown; codeBridgeVersion?: unknown }
  const read = await readJson(req, MAX_BODY)
  if (!read.ok) return read.response
  body = (read.body && typeof read.body === 'object' ? read.body : {}) as typeof body

  // Keep only the last ~12 turns to bound the prompt, and drop empties. Also
  // cap each turn: an unbounded message is a way to burn tokens on our bill.
  // Capability negotiation: legacy clients do not know these names. Never
  // offer OR emit a bridge action unless the requesting voice client supports v1.
  const supportsEditor = body?.codeBridgeVersion === CODE_BRIDGE_VERSION
  const turns = Array.isArray(body?.messages) ? body.messages : []
  if (supportsEditor && turns.some(m => typeof m?.content === 'string' && m.content.length > 4000)) {
    return NextResponse.json({ reply: 'That request is too long. No action was taken.', audio: null, action: null }, { headers: NO_STORE })
  }
  const messages: ChatMsg[] = turns
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, 4000) }))
  if (!messages.length || messages[messages.length - 1].role !== 'user')
    return NextResponse.json({ error: 'No question' }, { status: 400, headers: NO_STORE })

  // These common utterances have one unambiguous, argument-free meaning. Don't
  // let a text-only provider (or a model announcing a task without calling it)
  // turn them into a fictional result. Never match inside a longer sentence.
  if (supportsEditor) {
    const utterance = messages[messages.length - 1].content.trim().toLowerCase().replace(/[.!?]+$/, '').trimEnd()
    const shortcut = utterance === 'read my active file' ? 'get_active_file' : utterance === 'run my tests' ? 'run_tests' : null
    if (shortcut) return NextResponse.json({ reply: 'Waiting for VS Code.', audio: null, action: { name: shortcut, args: {} } }, { headers: NO_STORE })
  }

  const user = await prisma.user.findUnique({ where: { id: device.userId } })
  const name = user?.name || user?.email?.split('@')[0] || null
  // Must be a string: a non-string used to throw on `.slice()` (a 500). A
  // BCP-47 check also keeps newlines/instructions out of the system prompt.
  const language = languageTag(body.language)

  // Cap it: this is a summary, not a data dump.
  const system = typeof body.system === 'string' ? body.system.slice(0, 1500) : null

  // What the desktop remembers about this owner — capped per item and in count.
  const memories = Array.isArray(body.memories)
    ? body.memories.filter((m): m is string => typeof m === 'string' && !!m.trim()).slice(-40).map((m) => m.slice(0, 300))
    : []

  // Live screen context from the background watcher — tells the LLM what the
  // user is doing RIGHT NOW so it can help without being asked.
  const systemBlock = systemContext(system)
  const screenBlock = screenContextPrompt(body.screenContext)
  const clipboardBlock = clipboardContextPrompt(body.clipboard)
  const editorBlock = editorContextPrompt(body.editor)
  const documentBlock = documentContextPrompt(body.document)
  // The model can quote any supplied context. Do not give that reply to a
  // second service just to voice it, even on the web or rescue paths below.
  const privateContext = !!(systemBlock || screenBlock || clipboardBlock || editorBlock || documentBlock)
  const devicesBlock = await deviceContext(device)

  // One clock for the whole reply. The desktop stops waiting after 25 s, so
  // every model call below — fallbacks, the rescue, the web answer — shares a
  // single budget, and the voice only gets whatever is left after that. An
  // unreachable model backend therefore costs seconds and ends in an honest
  // `degraded` reply, instead of a request that outlives its listener.
  const llmDeadline = deadlineIn(LLM_BUDGET_MS)
  const replyDeadline = deadlineIn(CHAT_RESPONSE_BUDGET_MS)
  const voiceBudget = () => replyDeadline - Date.now()
  const speechFor = (text: string) => privateContext ? null : generateSpeech(text, voiceBudget())

  const result = await llmChatRich({
    system: persona(name, language) + systemBlock + memoryContext(memories) + devicesBlock + screenBlock + clipboardBlock +
      (supportsEditor ? '\nFor explicit editor/workspace requests, use the corresponding VS Code tool, not open_app, OS file search, a screenshot, or web search. Never claim an editor result yourself. If the complete write will not fit, ask for a smaller change.' : '') +
      // Last, so "answer from this text" outranks the editor-tool instruction above.
      editorBlock + documentBlock,
    messages,
    search: true,
    // An explanation, review or document summary needs more room than a one-liner.
    maxTokens: editorBlock || documentBlock ? 900 : 400,
    temperature: 0.85,
    tools: supportsEditor ? [...TOOLS, ...EDITOR_TOOLS] : TOOLS,
    deadline: llmDeadline,
  })

  // Groq/Llama sometimes writes the tool call as PLAIN TEXT instead of a
  // structured call — "<function=ask_web{...}>". Left alone, Sentinel would
  // speak that gibberish. Recover it into a real call and scrub the text.
  let call = result?.toolCall
  let recoveredText = result?.text || ''
  // Editor operations require a complete, structured tool call. In particular,
  // never turn partial JSON in model prose into a write or a no-argument task.
  const editorName = call?.name ?? recoveredText.match(/<function[=\\:\s]*([a-z_]+)/i)?.[1]
  if (editorName && isEditorAction(editorName)) {
    const args = supportsEditor && call ? editorArgs(editorName, call.args) : null
    return NextResponse.json({
      reply: !supportsEditor ? 'This client does not support VS Code requests.'
        : args ? 'Waiting for VS Code.' : 'Invalid or incomplete VS Code request. No action was taken.',
      audio: null, // Only the local editor can supply the outcome.
      action: args ? { name: editorName, args } : null,
    }, { headers: NO_STORE })
  }
  if (!call && recoveredText.includes('<function')) {
    const m = recoveredText.match(/<function[=\\:\s]*([a-z_]+)\s*(\{[\s\S]*?\})?/i)
    const named = m?.[1] || ''
    if (m && KNOWN_ACTIONS.has(named)) {
      let parsedArgs: Record<string, unknown> = {}
      try {
        parsedArgs = m[2] ? JSON.parse(m[2]) : {}
      } catch {
        // keep empty args
      }
      call = { name: named, args: parsedArgs }
      recoveredText = recoveredText.replace(m[0], '').replace(/<\/?function[^>]*>/gi, '').trim()
    }
  }

  // Live web questions are answered HERE, on the server.
  //
  // The main brain (Groq) has a knowledge cutoff and no web access, which is
  // why it used to insist it couldn't know anything current. Gemini's search
  // grounding does have the web, so the question is handed to it and the
  // answer comes back as ordinary speech — the desktop never sees a tool call.
  //
  // The safety net matters as much as the tool. With a dozen tools attached,
  // this model often ANNOUNCES a lookup — "let me check that for you, give me
  // a sec" — and then calls nothing, leaving a promise dangling and the
  // question unanswered. That's worse than refusing. So a stated intent to
  // look something up is honoured by actually looking it up.
  const stalled =
    !call &&
    /\b(let me (check|look|see|find)|give me a (sec|second|moment)|i'?ll (check|look|find out)|checking (on )?that|looking that up)\b/i.test(
      recoveredText
    )
  const lastUserTurn = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''

  const wantsWeb = call?.name === 'ask_web' || stalled
  if (wantsWeb) {
    const question =
      typeof call?.args?.question === 'string' ? call.args.question.slice(0, 300) : lastUserTurn.slice(0, 300)
    const answer = webSearchEnabled && question ? await answerFromWeb(question, persona(name, language), llmDeadline) : null

    // Either way we answer HERE and return, because both alternatives are bad:
    // "Done." (the generic action fallback) is a lie, and the model's own
    // "let me look that up, give me a sec" is a promise with nothing behind
    // it. A question that can't be answered deserves to be told so.
    const spoken =
      answer ||
      "I can't reach the web right now, so I'd only be guessing — and I'd rather not."
    const audio = await speechFor(spoken)
    return NextResponse.json({ reply: spoken, audio, action: null }, { headers: NO_STORE })
  }

  // The model can answer, act, or both. Turn an action into something to say,
  // so the user always hears a confirmation.
  let action: { name: string; args: Record<string, unknown> } | null = null
  let reply = recoveredText

  if (call && KNOWN_ACTIONS.has(call.name)) {
    // Only pass through arguments we understand, capped.
    const args: Record<string, unknown> = {}
    if (typeof call.args?.name === 'string') args.name = call.args.name.slice(0, 60)
    if (typeof call.args?.title === 'string') args.title = call.args.title.slice(0, 120)
    if (typeof call.args?.direction === 'string') args.direction = call.args.direction.slice(0, 10)
    if (typeof call.args?.query === 'string') {
      args.query = call.args.query.slice(0, call.name === 'search_conversations' ? 200 : 80)
    }
    if (typeof call.args?.limit === 'number' && Number.isFinite(call.args.limit)) {
      args.limit = Math.max(1, Math.min(8, Math.floor(call.args.limit)))
    }
    if (typeof call.args?.root === 'string') args.root = call.args.root.slice(0, 30)
    if (typeof call.args?.path === 'string') args.path = call.args.path.slice(0, 260)
    if (typeof call.args?.question === 'string') args.question = call.args.question.slice(0, 300)
    if (typeof call.args?.fact === 'string') args.fact = call.args.fact.slice(0, 300)
    if (typeof call.args?.on === 'boolean') args.on = call.args.on
    if (typeof call.args?.mode === 'string') args.mode = call.args.mode.slice(0, 20)
    // set_reminder: the time stays as spoken; the desktop parses it and refuses what it cannot.
    if (typeof call.args?.kind === 'string') args.kind = call.args.kind.slice(0, 20)
    if (typeof call.args?.task === 'string') args.task = call.args.task.slice(0, 200)
    if (typeof call.args?.when === 'string') args.when = call.args.when.slice(0, 80)
    if (typeof call.args?.window === 'string') args.window = call.args.window.slice(0, 20)
    if (typeof call.args?.full_list === 'boolean') args.full_list = call.args.full_list
    if (typeof call.args?.chunk === 'number' && Number.isFinite(call.args.chunk)) args.chunk = Math.max(1, Math.floor(call.args.chunk))
    action = { name: call.name, args }

    // The desktop replaces this with the real outcome, but we always have
    // something to say if it can't.
    if (!reply) {
      reply =
        call.name === 'open_app'
          ? `Opening ${args.name ?? 'that'}.`
          : call.name === 'focus_window'
          ? `Switching to ${args.name ?? args.title ?? 'that window'}.`
          : call.name === 'close_app'
          ? `Closing ${args.name ?? 'that'}.`
          : call.name === 'open_folder'
          ? `Opening ${args.name ?? args.root ?? 'that folder'}.`
          : call.name === 'open_file'
          ? `Looking for ${args.query ?? args.path ?? 'that file'}.`
          : call.name === 'read_document'
          ? `Let me read ${args.query ?? args.path ?? 'that file'}.`
          : call.name === 'reveal_in_explorer'
          ? `Showing ${args.query ?? args.path ?? args.name ?? 'that'} in File Explorer.`
          : call.name === 'clean_temp'
          ? 'Cleaning up temporary files.'
          : call.name === 'empty_recycle_bin'
          ? 'Emptying the Recycle Bin.'
          : call.name === 'take_screenshot'
          ? 'Taking a screenshot.'
          : call.name === 'look_at_screen'
          ? 'Having a look.'
          : call.name === 'lock_workstation'
          ? 'Locking your PC.'
          : call.name === 'power'
          ? `${args.mode === 'sleep' ? 'Putting your PC to sleep' : args.mode === 'restart' ? 'Restarting your PC' : 'Shutting your PC down'}.`
          : call.name === 'remember'
          ? "Got it, I'll remember that."
          : call.name === 'set_reminder'
          ? 'Setting that up.'
          : call.name === 'recent_changes'
          ? 'Checking what changed recently.'
          : call.name === 'daily_briefing'
          ? 'Putting together your daily briefing.'
          : call.name === 'search_conversations'
          ? 'Searching your past conversations.'
          : 'Done.'
    }
  }

  // No reply and no action usually means a bare "hello" confused the
  // tool-augmented model into returning nothing (or a bogus tool call). Don't
  // show a scary error for that — ask once more with NO tools to force a plain,
  // conversational answer.
  if (!reply && !action) {
    const rescue = await llmChatRich({
      system: persona(name, language) + systemContext(system) + memoryContext(memories) + editorBlock + documentBlock,
      messages,
      maxTokens: 200,
      temperature: 0.7,
      deadline: llmDeadline,
    })
    if (rescue?.text) reply = rescue.text
  }

  // No model produced anything: every provider is unreachable, failing, or out
  // of time. Say so in words (older desktops speak `reply` as-is) AND as a
  // flag, so a current desktop can show that it is running in limited mode,
  // keep doing what it can do locally, and not mistake this line for an answer.
  const degraded = !reply && result === null

  if (!reply) {
    // Keep it human. "Check your connection" reads as broken for what's usually
    // just the model having an off moment — and the backend was clearly reached.
    reply =
      result === null
        ? "I'm here, but my thinking's running slow right now — give me a second and try again."
        : "I'm here — what do you need?"
  }

  // The apology is spoken by the desktop's own voice: there is no point
  // spending more of the wait on a provider call for it.
  const audio = degraded ? null : await speechFor(reply)

  return NextResponse.json({ reply, audio, action, ...(degraded ? { degraded: true } : {}) }, { headers: NO_STORE })
}
