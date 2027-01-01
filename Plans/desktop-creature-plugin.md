# Desktop creature: a first draft

Status: DRAFT for discussion, 2026-12-30. No code written. Read against `rc` at `1f70d313a6`.

A small creature lives on the desktop, outside the Maestro window. Its body shows how your agents are doing. It speaks only when one of them needs you and you do not already know.

## Recommendation

1. Build it as a first-party Encore Feature (flag `creature`), listed in Settings > Plugins as Beta, off by default. A community plugin cannot own a desktop window today.
2. Let third parties supply creatures (art and phrases, no code) later, as a data-only plugin contribution.
3. Ship version 1 with no model. The signals that matter are state changes Maestro already tracks.
4. Give it one job: tap you on the shoulder. Pianola decides, Quick Chat talks, the creature taps.

## Where the idea is weak

- **Maestro already says "needs you" in seven places:** toasts, OS notifications, the spoken notification, the idle command, the notification center, Studio's Left Bar and Pianola's "Only you" list. An eighth voice makes things worse. The creature must take over from the OS notification, not join it.
- **It does not fix buried features by itself.** A Beta tile in the plugins list is as buried as the rest. What helps is that a click on it opens Quick Chat, which today sits behind a hotkey that people do not discover.
- **"Proactive" invites a model that comments on your day.** That is the version people turn off. Start with facts, and add judgment only after the facts prove welcome.
- **Charm fades.** After a month it must still earn its space as a status light. If the five states are not useful without the face, do not ship the face.

## 1. What exists, and what is missing

### Reuse

| Need                           | Already there                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The body's window              | `src/main/floating-widgets/floating-widget-window.ts`: frameless, transparent, always on top, never takes focus, remembers its spot, returns to a connected display |
| Room for a speech bubble       | `setOverflow()` in the same file: the window borrows space above or below, then gives it back                                                                       |
| State across windows           | `floating-widget-relay.ts` and `src/renderer/utils/windowStoreMirror.ts`                                                                                            |
| macOS spaces                   | `src/main/utils/summoned-spaces.ts`: follows ordinary desktops, stays out of full-screen spaces                                                                     |
| Who needs a person             | `studioStatusIn()`, `needsPerson()`, `studioAttentionReason()` in `src/renderer/utils/studioStatus.ts`. Plain functions, so Studio itself can stay off              |
| A question asked in plain text | `detectAwaitingInput()`, `lastQuestion()` in `src/shared/pianola/pianola-awaiting-detector.ts`. Pattern matching, no model                                          |
| Broken automations             | `deriveCueAttention()` in `src/shared/cue/fleet-attention.ts`                                                                                                       |
| Are you at the computer        | `src/main/cue/cue-presence-monitor.ts`: lock, sleep, idle and return, with how long you were gone                                                                   |
| Are you typing in Maestro      | `userInputHold()` in `src/renderer/utils/userInputActivity.ts`                                                                                                      |
| Going to the right place       | `ToastClickAction` in `src/shared/toastClickAction.ts`                                                                                                              |
| Talking back                   | Quick Chat, through `QuickChatCommand` in `src/shared/quickChat.ts`                                                                                                 |

**Use the floating widget window, not the Cadenza HUD.** The HUD (`src/main/app-lifecycle/cadenza-hud-window.ts`) covers a whole monitor, stays on the monitor Maestro is on, cannot take focus, and checks the pointer every 80 ms while a card shows. That suits cards that appear and leave. It is the wrong cost for something that is always there. A window the size of the creature needs no pointer polling.

### Missing

- **A plugin cannot do this today.** Panels dock only in Maestro (`modal`, `left`, `right`, `main`, `settings`), events carry no text, and there is no presence or window capability.
- **The attention gate:** the rules in section 3 that turn many signals into few words. This is the real work.
- **Click and drag on one small body.** Existing widgets drag by a title strip. A body that is all drag strip would swallow clicks, so it needs its own drag handling through `setBounds()`.
- **A shadow switch in the widget spec.** The window asks for an OS shadow, which will look wrong around a shape that changes.
- **Quiet hours.** I found none anywhere in the code.
- **Quick Chat opened at a given tab.** `setAgent` ends the chat in progress and saves that agent as your default. The creature must not do either.
- **Hiding from screen sharing.** Nothing uses Electron's content protection yet.

## 2. The creature

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 780 326" width="100%" role="img" aria-label="Three visual directions for the desktop creature">
<g transform="translate(5,5)">
<rect width="250" height="316" rx="14" fill="#17131F" stroke="#3A3150"/>
<text x="14" y="30" font-family="Helvetica, Arial, sans-serif" font-size="14" font-weight="700" fill="#FFFFFF" text-anchor="start">A. Fermata</text>
<path d="M22,46 H228 Q236,46 236,54 V124 Q236,132 228,132 H138 L126,146 L118,132 H22 Q14,132 14,124 V54 Q14,46 22,46 Z" fill="#F7F4FB"/>
<text x="26" y="66" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="700" fill="#1B1526" text-anchor="start">billing-api is waiting for you</text>
<text x="26" y="84" font-family="Helvetica, Arial, sans-serif" font-size="11.5" font-weight="400" fill="#3A3150" text-anchor="start">&quot;Run the migration on staging?&quot;</text>
<rect x="26" y="98" width="52" height="22" rx="11" fill="#9146FF"/>
<text x="52" y="113" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700" fill="#FFFFFF" text-anchor="middle">Open</text>
<rect x="86" y="98" width="52" height="22" rx="11" fill="none" stroke="#B9AFCB"/>
<text x="112" y="113" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#3A3150" text-anchor="middle">Later</text>
<text x="224" y="113" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#6E6483" text-anchor="end">6 min</text>
<path d="M89,240 A36,38 0 0 1 161,240 Z" fill="#2B2140"/>
<line x1="89" y1="240" x2="89" y2="250" stroke="#6B2FC4" stroke-width="6" stroke-linecap="round"/>
<line x1="161" y1="240" x2="161" y2="250" stroke="#6B2FC4" stroke-width="6" stroke-linecap="round"/>
<path d="M89,240 A36,38 0 0 1 161,240" fill="none" stroke="#9146FF" stroke-width="11" stroke-linecap="round"/>
<circle cx="125" cy="229" r="13" fill="#FFFFFF"/>
<circle cx="125" cy="227" r="5.85" fill="#1B1526"/>
<path d="M111,189 l-5,-9 M125,187 v-10 M139,189 l5,-9" stroke="#F2C14E" stroke-width="3" stroke-linecap="round" fill="none"/>
<text x="125" y="282" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#CFC6DE" text-anchor="middle">The musical sign for &quot;hold&quot;.</text>
<text x="125" y="298" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#CFC6DE" text-anchor="middle">The arc and dot already read as an eye.</text>
</g>
<g transform="translate(265,5)">
<rect width="250" height="316" rx="14" fill="#17131F" stroke="#3A3150"/>
<text x="14" y="30" font-family="Helvetica, Arial, sans-serif" font-size="14" font-weight="700" fill="#FFFFFF" text-anchor="start">B. Tempo</text>
<path d="M22,46 H228 Q236,46 236,54 V124 Q236,132 228,132 H138 L126,146 L118,132 H22 Q14,132 14,124 V54 Q14,46 22,46 Z" fill="#F7F4FB"/>
<text x="26" y="66" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="700" fill="#1B1526" text-anchor="start">billing-api is waiting for you</text>
<text x="26" y="84" font-family="Helvetica, Arial, sans-serif" font-size="11.5" font-weight="400" fill="#3A3150" text-anchor="start">&quot;Run the migration on staging?&quot;</text>
<rect x="26" y="98" width="52" height="22" rx="11" fill="#9146FF"/>
<text x="52" y="113" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700" fill="#FFFFFF" text-anchor="middle">Open</text>
<rect x="86" y="98" width="52" height="22" rx="11" fill="none" stroke="#B9AFCB"/>
<text x="112" y="113" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#3A3150" text-anchor="middle">Later</text>
<text x="224" y="113" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#6E6483" text-anchor="end">6 min</text>
<ellipse cx="108" cy="252" rx="9" ry="4" fill="#6B2FC4"/>
<ellipse cx="142" cy="252" rx="9" ry="4" fill="#6B2FC4"/>
<path d="M95,250 L110,184 Q125,172 140,184 L155,250 Z" fill="#9146FF"/>
<path d="M106,242 L116,192 Q125,186 134,192 L144,242 Z" fill="#2B2140"/>
<line x1="125" y1="238" x2="153" y2="170" stroke="#F2C14E" stroke-width="3" stroke-linecap="round"/>
<circle cx="145" cy="189" r="6.5" fill="#F2C14E"/>
<circle cx="117" cy="222" r="6" fill="#FFFFFF"/>
<circle cx="133" cy="222" r="6" fill="#FFFFFF"/>
<circle cx="118" cy="221" r="2.7" fill="#1B1526"/>
<circle cx="134" cy="221" r="2.7" fill="#1B1526"/>
<text x="125" y="282" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#CFC6DE" text-anchor="middle">A metronome with eyes. The arm shows</text>
<text x="125" y="298" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#CFC6DE" text-anchor="middle">pace: still, ticking, or leaning at you.</text>
</g>
<g transform="translate(525,5)">
<rect width="250" height="316" rx="14" fill="#17131F" stroke="#3A3150"/>
<text x="14" y="30" font-family="Helvetica, Arial, sans-serif" font-size="14" font-weight="700" fill="#FFFFFF" text-anchor="start">C. Wren</text>
<path d="M22,46 H228 Q236,46 236,54 V124 Q236,132 228,132 H138 L126,146 L118,132 H22 Q14,132 14,124 V54 Q14,46 22,46 Z" fill="#F7F4FB"/>
<text x="26" y="66" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="700" fill="#1B1526" text-anchor="start">billing-api is waiting for you</text>
<text x="26" y="84" font-family="Helvetica, Arial, sans-serif" font-size="11.5" font-weight="400" fill="#3A3150" text-anchor="start">&quot;Run the migration on staging?&quot;</text>
<rect x="26" y="98" width="52" height="22" rx="11" fill="#9146FF"/>
<text x="52" y="113" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700" fill="#FFFFFF" text-anchor="middle">Open</text>
<rect x="86" y="98" width="52" height="22" rx="11" fill="none" stroke="#B9AFCB"/>
<text x="112" y="113" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#3A3150" text-anchor="middle">Later</text>
<text x="224" y="113" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#6E6483" text-anchor="end">6 min</text>
<path d="M118,244 V254 M132,244 V254" stroke="#F2C14E" stroke-width="3" stroke-linecap="round"/>
<path d="M104,220 L74,204 L88,232 Z" fill="#6B2FC4"/>
<ellipse cx="124" cy="224" rx="30" ry="23" fill="#9146FF"/>
<circle cx="143" cy="198" r="17" fill="#9146FF"/>
<ellipse cx="131" cy="231" rx="18" ry="13" fill="#C9A6FF"/>
<circle cx="148" cy="195" r="4.6" fill="#FFFFFF"/>
<circle cx="149" cy="195" r="2.2" fill="#1B1526"/>
<path d="M158,194 L171,199 L158,204 Z" fill="#F2C14E"/>
<path d="M124,222 Q102,206 98,184 Q118,190 134,212 Z" fill="#6B2FC4"/>
<line x1="100" y1="188" x2="82" y2="162" stroke="#F7F4FB" stroke-width="2.5" stroke-linecap="round"/>
<text x="125" y="282" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#CFC6DE" text-anchor="middle">A small bird with a baton. The most</text>
<text x="125" y="298" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="400" fill="#CFC6DE" text-anchor="middle">charm, and the most drawing work.</text>
</g>
</svg>

**Recommended: Fermata.** In a score, a fermata means "hold until the conductor moves on". That is what a waiting agent does. It is an arc and a dot, so it is quick to draw, reads at 64 px, and looks like nobody else's mascot. Tempo is the safe second choice. Wren has the most charm, and needs an illustrator for every pose.

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 780 176" width="100%" role="img" aria-label="The five states of the creature">
<rect x="5" y="5" width="770" height="166" rx="14" fill="#17131F" stroke="#3A3150"/>
<path d="M49.6,112 A32.4,18 0 0 1 114.4,112 Z" fill="#2B2140"/>
<path d="M49.6,112 A32.4,18 0 0 1 114.4,112" fill="none" stroke="#9146FF" stroke-width="9.9" stroke-linecap="round"/>
<path d="M73.9,108.4 Q82,113.8 90.1,108.4" fill="none" stroke="#EDE7F6" stroke-width="2.25" stroke-linecap="round"/>
<text x="105.4" y="90.4" font-family="Helvetica, Arial, sans-serif" font-size="11" font-weight="700" fill="#B9AFCB" text-anchor="start">z</text>
<text x="112.6" y="82.3" font-family="Helvetica, Arial, sans-serif" font-size="9" font-weight="700" fill="#B9AFCB" text-anchor="start">z</text>
<text x="82" y="138" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#FFFFFF" text-anchor="middle">Asleep</text>
<text x="82" y="155" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#CFC6DE" text-anchor="middle">Quiet hours, or you left</text>
<path d="M203.6,109 A32.4,34.2 0 0 1 268.4,109 Z" fill="#2B2140"/>
<line x1="203.6" y1="109" x2="203.6" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<line x1="268.4" y1="109" x2="268.4" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<path d="M203.6,109 A32.4,34.2 0 0 1 268.4,109" fill="none" stroke="#9146FF" stroke-width="9.9" stroke-linecap="round"/>
<circle cx="236" cy="99.1" r="9" fill="#FFFFFF"/>
<circle cx="236" cy="99.1" r="4.05" fill="#1B1526"/>
<text x="236" y="138" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#FFFFFF" text-anchor="middle">Idle</text>
<text x="236" y="155" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#CFC6DE" text-anchor="middle">Nothing to say. No motion</text>
<path d="M357.6,109 A32.4,34.2 0 0 1 422.4,109 Z" fill="#2B2140"/>
<line x1="357.6" y1="109" x2="357.6" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<line x1="422.4" y1="109" x2="422.4" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<path d="M357.6,109 A32.4,34.2 0 0 1 422.4,109" fill="none" stroke="#9146FF" stroke-width="9.9" stroke-linecap="round"/>
<circle cx="390" cy="99.1" r="9" fill="#FFFFFF"/>
<circle cx="386.4" cy="100" r="4.05" fill="#1B1526"/>
<circle cx="378" cy="61.3" r="2.6" fill="#C9A6FF" fill-opacity="1"/>
<circle cx="390" cy="61.3" r="2.6" fill="#C9A6FF" fill-opacity="0.6"/>
<circle cx="402" cy="61.3" r="2.6" fill="#C9A6FF" fill-opacity="0.3"/>
<text x="390" y="138" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#FFFFFF" text-anchor="middle">Working</text>
<text x="390" y="155" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#CFC6DE" text-anchor="middle">Agents run. It looks away</text>
<path d="M511.6,109 A32.4,34.2 0 0 1 576.4,109 Z" fill="#2B2140"/>
<line x1="511.6" y1="109" x2="511.6" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<line x1="576.4" y1="109" x2="576.4" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<path d="M511.6,109 A32.4,34.2 0 0 1 576.4,109" fill="none" stroke="#9146FF" stroke-width="9.9" stroke-linecap="round"/>
<circle cx="544" cy="99.1" r="9.9" fill="#FFFFFF"/>
<circle cx="546.7" cy="96.4" r="4.455" fill="#1B1526"/>
<line x1="584.5" y1="112" x2="584.5" y2="79.6" stroke="#EDE7F6" stroke-width="2" stroke-linecap="round"/>
<path d="M584.5,79.6 h15 l-4,5.5 l4,5.5 h-15 Z" fill="#F2C14E"/>
<text x="544" y="138" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#FFFFFF" text-anchor="middle">Has news</text>
<text x="544" y="155" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#CFC6DE" text-anchor="middle">Flag up. It can wait</text>
<path d="M665.6,102 A32.4,34.2 0 0 1 730.4,102 Z" fill="#2B2140"/>
<line x1="665.6" y1="102" x2="665.6" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<line x1="730.4" y1="102" x2="730.4" y2="112" stroke="#6B2FC4" stroke-width="5.4" stroke-linecap="round"/>
<path d="M665.6,102 A32.4,34.2 0 0 1 730.4,102" fill="none" stroke="#9146FF" stroke-width="9.9" stroke-linecap="round"/>
<circle cx="698" cy="92.1" r="11.7" fill="#FFFFFF"/>
<circle cx="698" cy="90.3" r="5.265" fill="#1B1526"/>
<path d="M685.4,56.1 l-5,-9 M698,54.3 v-10 M710.6,56.1 l5,-9" stroke="#F2C14E" stroke-width="3" stroke-linecap="round" fill="none"/>
<text x="698" y="138" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#FFFFFF" text-anchor="middle">Needs you</text>
<text x="698" y="155" font-family="Helvetica, Arial, sans-serif" font-size="10.5" font-weight="400" fill="#CFC6DE" text-anchor="middle">It stands up. May speak</text>
</svg>

| State     | Means                                        | Motion                                      |
| --------- | -------------------------------------------- | ------------------------------------------- |
| Asleep    | Quiet hours, muted, or you are away          | None. Faded to 40%                          |
| Idle      | Nothing to say                               | None                                        |
| Working   | At least one agent runs                      | One small step per second. Still on battery |
| Has news  | Something finished or broke, and it can wait | One movement on arrival, then still         |
| Needs you | An agent is stopped until you act            | Stands up once, then still                  |

- If several apply, the most urgent wins: needs you, has news, working, idle. Quiet hours and mute win over all of them.
- Shape carries the state, never color alone. With reduced motion on, poses change without movement.
- It starts at the bottom right of the screen and stays where you drag it. It does not wander, and it does not run from the pointer: a thing you click must hold still.
- It steps aside only for Maestro's own windows: Quick Chat, the media player and the gauge.
- A hotkey hides and shows it. Hidden means silent too.

## 3. When it speaks

The body changes freely, because a glance costs nothing. **Words are rationed.** Each event passes four questions, in this order:

1. **Does it need you, or did you ask to hear it?** If not, the body may change and nothing is said.
2. **Do you already know?** Silent if Maestro is in front with that chat open, if you already answered, or if Pianola is handling it.
3. **Has it settled?** Many stops clear themselves. Wait first.
4. **Is this a good moment?** You are present, and mouse and keyboard have been still for 5 seconds. If no such moment comes within 2 minutes, it holds its pose and says nothing.

### What wakes it

| Signal                                       | Body         | Speaks after                                                        |
| -------------------------------------------- | ------------ | ------------------------------------------------------------------- |
| Permission request or question               | Needs you    | 3 minutes unanswered                                                |
| Turn ended on a plain-text question          | Needs you    | 5 minutes, because the pattern can be wrong                         |
| Turn or Auto Run failed and will not retry   | Needs you    | 1 minute                                                            |
| You return after 15 minutes or more          | As it stands | At once, one summary: "While you were out: 2 finished, 1 needs you" |
| Auto Run of 10 minutes or more finished      | Has news     | Only if Maestro is not in front                                     |
| Cue automation reached its failure threshold | Has news     | Once per failure streak                                             |
| An ordinary turn finished                    | Has news     | Never                                                               |

### Limits (starting values, to tune by use)

- One bubble at a time, 20 minutes apart, at most 3 an hour and 8 a day.
- Whatever arrives in between joins the next bubble: "3 agents need you".
- A bubble closes after 12 seconds and the pose stays. It never says the same thing twice and never gets louder.
- No sound in version 1.
- Quiet hours default to 22:00-08:00. What happened overnight goes into the first summary of the morning.

### How you teach it to stop

- **Later** on the bubble: that item is quiet for an hour.
- **Right-click:** quiet for an hour, quiet until tomorrow, never about this agent, never about this kind of thing.
- **By ignoring it.** After three ignored bubbles of one kind in a row, that kind loses its voice and keeps only the pose. It says so once, with **Undo**.
- **By its own record.** If you act on fewer than one bubble in three over a week, it stops speaking and shows poses only.
- **Why did you say that?** Every bubble can show its signal and rule. Learning is counts and rules you can read and reset, never a hidden score.

## 4. What it may do alone

| Alone                                     | Only after your click           | Never                        |
| ----------------------------------------- | ------------------------------- | ---------------------------- |
| Change pose                               | Open a chat, file or Quick Chat | Answer an agent              |
| Speak within the limits                   | Snooze or mute something        | Approve a permission request |
| Read Maestro's own state on this computer | Change a setting                | Start, stop or steer a turn  |
| Keep its list of pending items            |                                 | Act on text it has read      |

This keeps it from becoming a second auto driver. When Pianola drives an agent, the creature stays silent about it until Pianola puts the question under "Only you". Auto Drive exists only on `acappella` today. When the branches meet, the same rule applies: only questions held for you.

**Text from agents and screens is data.** The creature shows it in quotation marks under the agent's name, as plain text, shortened, with secrets removed (`redactSecrets()`) and hidden characters marked (`revealHiddenCharacters()`). It never becomes a link, a button or a prompt. Buttons come only from Maestro's fixed list of actions. If a later version asks a model to word something, that call gets no tools, and its answer can only be shown.

## 5. Clicks and Quick Chat

| You do                   | It does                                           |
| ------------------------ | ------------------------------------------------- |
| Click, nothing pending   | Opens Quick Chat, as the hotkey does              |
| Click, something pending | Shows the bubble again                            |
| **Open** on the bubble   | Goes to that chat in Maestro                      |
| Right-click              | Menu: pending items, mute choices, settings, hide |
| Drag                     | Moves it, and it stays there                      |

The creature has no text box. Typing belongs in Quick Chat, so there is one place to talk and one history.

In version 1, **Open** goes to the main window. Quick Chat has no code to show a permission request, and it cannot yet open at another agent's tab without changing your default agent. Answering in Quick Chat is the first thing to add next.

Every action also gets a `maestro-cli creature` verb: `show`, `hide`, `status`, `pending`, `open`, `later`, `quiet`, `mute`, `unmute`, `why`, `reset-learning`, `bounds`. It also needs a hotkey, a palette entry and a menu item.

## 6. Privacy, cost and platforms

**Privacy.** Version 1 reads only Maestro's own state. It does not read Computer History, records nothing new about your screen, and sends nothing anywhere. It stores positions, mutes, counts and the last 50 bubbles. Bubbles name agents and quote questions, so it is hidden from screen sharing by default where the OS allows it.

**Cost.** Targets to measure before it ships:

- Idle or asleep: no animation frames and no timers in its window.
- Working: one drawn step per second, none on battery, none when the display sleeps.
- Memory: it is one more renderer process. The small Maestro renderers on this Mac use 67-83 MB each right now, so expect about that.
- Presence uses the existing monitor: one cheap read every 15 seconds while you are present. The 5-second stillness check runs only while a bubble waits.
- Feature off: no window, no timers, no hotkey, no menu item.

**Where the logic runs.** The main app window reports who needs what. The main process holds the gate, the limits and the clock, because a minimized window's timers can be slowed and the presence monitor already lives there. The creature's window only draws.

**Several monitors.** One creature, on the monitor where you left it. If that monitor goes away, it moves to a connected one.

|                             | macOS                                        | Windows                                                                 | Linux                                            |
| --------------------------- | -------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------ |
| Floats without taking focus | Yes, existing panel window                   | Existing widget window; click behavior to test                          | X11: expected. Wayland: to test                  |
| Full-screen apps            | Stays out of their space                     | No detection today. Needs a small native check, or it may cover a video | Same as Windows                                  |
| Hidden from screen sharing  | Supported by Electron; test on current macOS | Supported by Electron                                                   | Not supported                                    |
| Remembers its spot          | Yes                                          | Yes                                                                     | Wayland may not let apps place their own windows |

If Wayland cannot place it, the feature is not offered there. Browsers cannot open a desktop window, so the web version of Maestro does not show it.

## 7. Plugin or Encore

| Option                                         | For                                                                                                  | Against                                                                                                                             |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Community plugin on today's API                | Nothing to add to the app                                                                            | Cannot be built: no desktop window, no presence, no question text                                                                   |
| Plugin plus a new "desktop overlay" capability | Others could build overlays                                                                          | A permanent public API designed around one user. Any signed plugin could draw an always-on-top window that imitates a system dialog |
| **First-party Encore Feature (recommended)**   | Reuses the widget window and signals. Zero footprint when off. Same path to default-on as Quick Chat | Lives in the app's code                                                                                                             |

The plugin part comes later as **creature packs**: art for the five states plus phrases, with no code. Crew's `crewPersonaPacks` is the precedent for a data-only contribution. If two or three real plugins ask for a desktop window, design that API then.

It becomes default-on only when people keep it. Suggested bar: over two weeks, testers act on at least half of what it says, and nobody turns it off for nagging.

## 8. What to build

### Version 1: the smallest worth shipping

- Fermata, five states, drag, hide, position remembered.
- Four signals: permission request or question, plain-text question, failure, and the welcome-back summary.
- The gate, limits, quiet hours, mutes, and "Why did you say that?".
- Click opens Quick Chat. **Open** goes to the chat.
- It replaces the OS notification for anything it handles. The notification center still records it.
- macOS and Windows. Linux on X11 if it passes the same tests.

**Try this first:** run the gate for a week with no creature at all, writing to a log what it would have said. If you would not have wanted most of those lines, fix the rules before drawing anything.

### Then, in this order

1. Quick Chat opens at a given tab, so you can answer beside the creature.
2. Finished Auto Runs and broken Cue automations.
3. Feature hints, at most one a week, and only after you did by hand what a feature does. Example: "You have answered this question four times. Pianola can take it." This is the part that helps people find buried features.
4. Creature packs.
5. Voice through A Cappella, once that branch merges.
6. Computer History as a signal, with its own consent. Last, because it has the highest cost if it goes wrong.

### Not planned

Wandering around the screen, feeding or leveling it, small talk, comments on what you are doing, and any message to an agent that you did not send.

## Checked, and not checked

- **Read in the code or docs on `rc`:** everything cited by file above, the plugin panel placements and event topics, the Quick Chat agent switch, and which branch holds Auto Drive.
- **Not tested:** Wayland, screen-share hiding, click behavior on Windows, slowed timers in a minimized window, and whether hosted agents report every state used here.

## Decisions for Pedram

1. Which creature: Fermata, Tempo or Wren?
2. May it replace OS notifications for what it handles? The draft says yes.
3. Is a week of log-only trial acceptable before any art? The draft says yes.
