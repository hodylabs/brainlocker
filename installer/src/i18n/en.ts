import type { Messages } from "./types";

export const en: Messages = {
  common: {
    continue: "Continue",
    back: "Back",
    copy: "Copy",
    copied: "Copied ✓",
    copyBoth: "Copy both",
    copyLink: "Copy link",
    copyAddress: "Copy address",
    connect: "Connect",
    connecting: "Connecting…",
    connected: "Connected ✓",
    openSettings: "Open settings",
    emailDetails: "Email these to myself",
    notNow: "Not now",
    tryAgain: "Try again",
    checking: "Checking…",
    ready: "Ready",
    notFound: "Not found",
    demoMode: "Demo mode",
    appTitle: "Brain Locker",
    continueToConnectionDetails: "Continue to connection details",
    trySetupAgain: "Try setup again",
    skipUpdateForNow: "Skip update for now",
  },
  settings: {
    title: "Settings",
    language: "Language",
    languageDesc: "Choose how the Brain Locker app is displayed on this computer.",
    english: "English",
    italian: "Italiano",
  },
  settingsPanel: {
    title: "Advanced Settings",
    tokensOff:
      "This Brain Locker signs you in in your browser, so change these settings in your dashboard. The search model is the exception: it cannot be changed while token sign-in is off.",
    lede: "How your Brain Locker remembers and recalls. Changes apply to your next search.",
    sectionRecall: "Recall",
    sectionRemember: "Remember",
    sectionHistory: "History and trash",
    sectionAi: "AI",
    sectionMatching: "Matching",
    custom: "Custom",
    customNote: "These values were set outside the app and don't match a preset. Picking a level below will replace them.",
    // Shown above the History and trash controls for anyone who can see but
    // not change them (4.0, UX-D.2).
    historyReadOnly: "Only the locker's owner or an admin can change how long the trash keeps memories or how many versions are kept.",
    // The shared lede above is wrong here (it promises "next search"). Trash
    // length and versions kept run on different schedules, so this says both.
    historyLede: "A new trash length applies at the next cleanup, usually overnight. A new versions-kept number applies to each memory the next time it changes; lowering it removes older versions then, and raising it does not bring back ones already removed.",
    reset: "Reset to default",
    save: "Save changes",
    cancel: "Cancel",
    unsaved: "{count} unsaved changes",
    unsavedOne: "1 unsaved change",
    saving: "Saving…",
    saved: "Saved",
    loadFailed: "We couldn't load Advanced Settings. Close this window and try again.",
    recency: {
      label: "How much recent memories outrank older ones",
      desc: "Older memories gradually lose ground to newer ones. This sets how steeply older memories lose ground, and how much protection settled, important memories get.",
      levels: {
        timeless: {
          name: "Timeless",
          notice: "Age barely matters. Good if your locker is mostly reference you want found regardless of when you saved it.",
        },
        balanced: {
          name: "Balanced",
          notice: "The default. Recent wins ties, but a strong old match still beats a weak new one.",
        },
        recent_first: {
          name: "Recent-first",
          notice: "Newer memories dominate. Good for fast-moving work, at the cost of burying older context.",
        },
      },
    },
    variety: {
      label: "Variety in results",
      desc: "When several memories say nearly the same thing, Brain Locker can return all of them or spread the results out.",
      levels: {
        focused: { name: "Focused", notice: "The closest matches, even if a few repeat each other." },
        balanced: { name: "Balanced", notice: "The default." },
        varied: {
          name: "Varied",
          notice: "A wider spread of different memories. Some very close matches get dropped to make room.",
        },
      },
    },
    connections: {
      label: "How far to follow connections",
      desc: "Past direct matches, Brain Locker can walk the links between memories and pull in what they connect to.",
      levels: {
        off: { name: "Off", notice: "Direct matches only." },
        nearby: { name: "Nearby", notice: "One step out. Surfaces obvious context you didn't search for." },
        extended: {
          name: "Extended",
          notice: "Two steps out. Richer context, and occasionally something you'd call a stretch.",
        },
      },
    },
    detail: {
      label: "How much detail comes back",
      desc: "Sets how much of each memory gets sent to your assistant.",
      levels: {
        compact: {
          name: "Compact",
          notice: "Short snippets. Leaves the most room in your assistant's context window.",
        },
        standard: { name: "Standard", notice: "The default. Full text for the top matches, snippets below." },
        full: { name: "Full", notice: "More of every memory. Best answers, uses noticeably more context." },
      },
    },
    duplicates: {
      label: "Flagging near-duplicate saves",
      desc: "When something very similar is already stored, the new memory is saved with a flag. Only an exact repeat is blocked.",
      note: "Applies to new saves. Duplicates already in your locker aren't affected.",
      levels: {
        permissive: { name: "Permissive", notice: "Flags only the closest matches." },
        standard: {
          name: "Standard",
          notice: "The default. Exact repeats are blocked, similar ones flagged.",
        },
        strict: {
          name: "Strict",
          notice: "Flags more, sometimes memories that are only related.",
        },
      },
    },
    compression: {
      label: "Compressing old memories",
      desc: "Each night, old memories you rarely recall can be folded into summaries so search stays sharp.",
      note: "Takes effect on tonight's run. Already-compressed memories stay compressed.",
      levels: {
        conservative: {
          name: "Conservative",
          notice: "Protects more. Your locker grows larger and searches get gradually slower.",
        },
        standard: {
          name: "Standard",
          notice: "The default. Important or frequently-recalled memories are never compressed.",
        },
        aggressive: {
          name: "Aggressive",
          notice: "Compresses sooner. Leaner locker, and detail in old memories is summarized away.",
        },
      },
    },
    trash: {
      label: "How long forgotten memories wait in the trash",
      desc: "A forgotten memory sits in the trash before it's removed for good, so you can still bring it back if you meant to keep it.",
      levels: {
        short: { name: "1 week", notice: "Removed for good after 7 days." },
        standard: { name: "2 weeks", notice: "The default. Removed for good after 14 days." },
        long: { name: "1 month", notice: "Removed for good after 30 days." },
        extended: { name: "3 months", notice: "Removed for good after 90 days." },
      },
    },
    versions: {
      label: "How many changes are kept per memory",
      desc: "Brain Locker keeps a memory's past versions so an edit can be undone. Older versions fall off as new ones arrive.",
      levels: {
        brief: { name: "10", notice: "The last 10 changes to a memory are kept." },
        standard: { name: "20", notice: "The default. The last 20 changes to a memory are kept." },
        extended: { name: "50", notice: "The last 50 changes to a memory are kept." },
      },
    },
    model: {
      label: "Which AI model to use",
      desc: "Used for sorting and summarizing your memories. It is not used for search itself or for the insights Brain Locker draws between memories, which have their own model below. Every model here runs on your own Cloudflare account.",
      sizeNote: "Larger models write better summaries and cost more neurons. Smaller ones are faster and cheaper.",
      neuronsNote: "Neurons are Cloudflare's usage unit for AI. Your plan includes a daily allowance.",
    },
    insightModel: {
      label: "Which AI model draws insights",
      desc: "Used only when Brain Locker compares two memories and writes an insight about how they connect. The model above handles sorting and summarizing.",
      sizeNote: "Larger models draw sharper insights and cost more neurons. Smaller ones are faster and cheaper.",
      defaultNote: "Comparing two memories is a harder judgment than summarizing one, so this defaults to a larger model than the one above. Since the comparison itself is short, it costs about the same.",
    },
    migration: {
      lede: "How your Brain Locker reads your memories and matches them to what you ask for.",
      label: "How your memories are read",
      desc:
        "Each memory is read once when you save it, and searches are matched against that " +
        "reading. When a new version of Brain Locker reads differently, everything you have " +
        "already saved has to be read again.",
      // Counted in memories, the same unit the progress line uses. The piece
      // count appears only where it is about the daily AI allowance, so the two
      // screens never present the same job in two different units.
      entries: "{entries} memories saved, all to be read again.",
      entriesOne: "1 memory saved, to be read again.",
      entriesNone: "No memories saved yet, so there is nothing to read again.",
      unknownValue: "Not yet known",
      storageWarning:
        "This is more than a free Cloudflare account can hold for a locker your " +
        "size. While the rebuild runs, both the old and new search data are kept " +
        "so nothing is lost if it stops. That is when it would run out. " +
        "Saving new memories would start failing. A paid Cloudflare plan avoids it.",
      upToDate: "Your memories are read the way this version does it. Nothing to do.",
      offer:
        "This version of Brain Locker reads memories in a new way. Rebuild your search data " +
        "so it can find what you have already saved. It runs on your own Cloudflare account.",
      dirtyNote: "Save or cancel your other changes first.",
      startButton: "Rebuild search data",
      confirmTitle: "Before you start",
      // One full-weight sentence. The rest of this screen is a grey block, and a
      // grey block before a one-way operation does not get read.
      confirmLead: "Search will be incomplete until this finishes.",
      confirmBody:
        "Your memories are safe: only what your Brain Locker uses to search gets rebuilt.",
      point1: "Memories not read again yet won't come back in results.",
      point2: "It uses your daily AI allowance, and pauses for the day if that runs out.",
      // How long, in the only unit the app can honestly promise: batches are
      // capped by pieces, and the rounds run one after another.
      point3: "{chunks} pieces to read again: about {rounds} rounds, one after another.",
      point4: "Nothing is deleted until you choose to free the old search data at the end.",
      modelLine: "Model: {name}",
      confirmButton: "Yes, rebuild it",
      cancelButton: "Not now",
      startingTitle: "Getting ready",
      startingBody:
        "Setting up the new way of reading your memories, then pointing your Brain Locker " +
        "at it. This usually takes a few minutes. Leave this window open.",
      runningTitle: "Reading your memories again",
      runningBody:
        "Search is incomplete until this finishes. Leave this window open, or pause and " +
        "come back. Nothing already read again is lost either way. The total can go up " +
        "if you save something new while this runs.",
      pauseButton: "Pause for now",
      pausing: "Pausing after this round…",
      pausedTitle: "Paused",
      pausedBody:
        "Everything read again so far is saved. Search stays incomplete until you carry " +
        "on, and carrying on costs nothing for what's already done.",
      progress: "{done} of {total} memories read again",
      progressPending: "Working through them now…",
      // Label form on purpose: it reads correctly at any count. Worded as
      // attempts because a memory that failed stays in front of the cursor and
      // is tried again, so this is a count of tries and not a count of losses.
      skipped:
        "Memories that couldn't be read again yet: {failed}. They get another try as this " +
        "carries on.",
      stalledTitle: "Paused for today",
      stalledBody:
        "Today's AI allowance is used up. Everything done so far is saved, and picking it " +
        "up again costs nothing for what's already done. Come back tomorrow, or whenever " +
        "your allowance resets.",
      // The other stall. "Come back tomorrow" is advice that can never work here,
      // and Carry on alone would rerun the identical failing round forever.
      stalledFailingTitle: "One memory is blocking the rebuild",
      stalledFailingBody:
        "The same memory keeps failing, so the last round got nothing done. Waiting won't " +
        "change that. The next try would run the identical round. Try again in case it " +
        "was a blip, or start over to forget where it got to and read everything from the " +
        "beginning.",
      resumeButton: "Carry on",
      startOverButton: "Start over instead",
      startOverNote:
        "Starting over reads every memory again, including the ones already done, and " +
        "spends your AI allowance on that work a second time.",
      resettingTitle: "Starting over",
      resettingBody:
        "Clearing the record of what has been read again, then beginning from your first " +
        "memory.",
      interruptedTitle: "A rebuild was left unfinished",
      interruptedBody:
        "A rebuild stopped partway: {done} of {total} done. Search stays incomplete until " +
        "it finishes, and carrying on costs nothing for what's already done.",
      failedTitle: "The rebuild stopped",
      failedBody:
        "Your memories are untouched and everything read again so far is saved. Carrying " +
        "on picks up where it stopped. It won't start over.",
      // Its own screen. Stacked under the failed copy this said the same thing
      // twice, in two voices, the second in red arguing with the first.
      stuckTitle: "The rebuild stopped making progress",
      stuck:
        "Nothing is lost, and everything read again so far is saved. Trying again in a few " +
        "minutes often clears it; if it doesn't, start over.",
      doneTitle: "Your memories have all been read again",
      doneBody:
        "Search is complete again, and your Brain Locker is now matching memories the new way.",
      freeLabel: "Free up the old search data",
      freeDesc:
        "The search data from before the rebuild is still taking up space. Your memories " +
        "aren't touched. This only removes the leftover search data your Brain Locker no " +
        "longer uses. It is the one step here that can't be undone.",
      freeButton: "Free up the old data",
      freeConfirm: "Yes, free it up. I know this can't be undone",
      freeKeep: "Keep it for now",
      freeing: "Freeing up the old search data",
      freeingBody: "This only takes a moment.",
      freedTitle: "All done",
      freedBody:
        "Your Brain Locker reads and matches your memories the new way, and the old search " +
        "data is gone. Nothing else changed.",
      loading: "Checking how your memories are read…",
      loadFailed: "We couldn't check your search settings right now. Try again in a moment.",
      barRunning:
        "Reading your memories again: {done} of {total} done. Other settings are locked " +
        "until it finishes.",
      barWorking: "Working on your Brain Locker. Other settings are locked until this finishes.",
    },
  },
  steps: {
    navLabel: "Setup steps",
    start: "Start",
    protect: "Passkey",
    signIn: "Sign in",
    find: "Find",
    connect: "Connect",
    build: "Build",
    tools: "Tools",
    details: "Details",
    backTo: "Back to {step}",
    locked: "Done already. Setup cannot go back to this step.",
    compact: "Step {n} of {total}",
  },
  value: {
    statSetup: "2 min setup",
    statCost: "Free for you and your family",
    statData: "Your data, your account",
  },
  welcome: {
    title: "Set up your Brain Locker",
    lede:
      "One private memory for the AI apps you choose. " +
      "It lives in a Cloudflare account you control.",
    getStarted: "Create a new Brain Locker",
    alreadyHave: "Connect a Brain Locker I already have",
    footnote: "Free to start · Your data stays in the Cloudflare account you choose",
  },
  audience: {
    title: "Will you use this on your own or with a team?",
    lede:
      "Choose how you plan to use this new Brain Locker. If you were invited to someone else's team, go back and choose 'Connect a Brain Locker I already have.'",
    justMe: "Just me",
    aTeam: "Create a team locker",
    existingTitle: "Will you use this Brain Locker with a team?",
    existingLede:
      "You can make this a team locker. Each person has private memories and can choose what to share with the team. If you choose a team, you can invite people later from the dashboard.",
    existingFootnote:
      "This choice becomes permanent once someone joins the team. Your existing personal memories stay private.",
    footnote:
      "In a team locker, each person has their own sign-in and private memories. People choose which memories to share with the team.",
  },
  connectExisting: {
    title: "Connect to a Brain Locker",
    // The lede on `manualEntryScreen`, which is where "none found", "Enter the
    // address myself" and a pasted address all land - so it is the screen a
    // team member reaches, their brain being in the owner's Cloudflare account
    // rather than their own. It sits directly above a field that accepts either
    // credential and must name both.
    lede:
      "Paste the Brain Locker web address, then enter either its password or the team sign-in token from your invitation. If you sign in to it with a passkey, leave the second box empty. Connecting only saves access on this computer.",
    addressPlaceholder: "Brain Locker web address (paste the link you were given)",
    passwordPlaceholder: "Password or team sign-in token",
    connect: "Connect this computer",
    footnote:
      "Find the address in Connection details on another computer, or in the invitation or confirmation email.",
    chooseLede:
      "Choose how to connect. If this is your own Brain Locker, we can look for it in your Cloudflare account. If you were invited to a team, use the address and sign-in token from your invitation.",
    signInButton: "Find my Brain Locker in Cloudflare",
    signInHint: "Use this only for a Brain Locker in your own Cloudflare account.",
    signInFootnote:
      "For a Brain Locker you set up yourself, Cloudflare lets us look up its address. Cloudflare handles the sign-in; this app never sees your Cloudflare password. If someone invited you to their team, you do not need a Cloudflare account: choose 'I have an address or team sign-in token.'",
    manualButton: "I have an address or team sign-in token",
    accountPickerTitle: "Which Cloudflare account should we search?",
    accountPickerLede: "Choose the account where you created your Brain Locker.",
    searchingTitle: "Looking for your Brain Locker",
    searchingLede: "Searching this Cloudflare account. This can take up to a minute.",
    searchingStep: "Looking for Brain Lockers in this account",
    pickTitleOne: "Is this the Brain Locker you want to connect?",
    pickTitleMany: "Which Brain Locker do you want to connect?",
    pickLedeOne: "Choose it to continue, or use an address from another computer or invitation.",
    pickLedeMany: "Choose the Brain Locker you want to connect to.",
    noneFound:
      "We didn't find a Brain Locker in that Cloudflare account. It may be in another account, use a different web address, or belong to a team that invited you. Paste the address you were given below.",
    unlockTitle: "Enter your sign-in details",
    unlockLede:
      "Use the password for this Brain Locker, or the team sign-in token from your invitation. If you sign in to it with a passkey, leave the box empty. Connecting only saves access on this computer.",
    lostPassword: "Lost access?",
    memberTokenHelp: "I'm a team member. Ask my admin for a new token",
    memberTokenHelpTitle: "Ask your team admin for a new token",
    memberTokenHelpLede: "A token that's been replaced, or an account that's been suspended or removed, can't be repaired on this computer. Ask whoever invited you to issue a new one.",
  },
  lostAccess: {
    title: "Your memories are safe",
    lede:
      "If you can't sign in, get a new setup code. It works once, and lets you " +
      "add a new passkey in your browser.",
    bodySignedIn:
      "You're signed in to the Cloudflare account your Brain Locker lives in, " +
      "and that is what lets you in again.",
    bodySignIn:
      "Your Brain Locker lives in your own Cloudflare account, and that is what " +
      "lets you in again. Sign in there first.",
    notice:
      "No memories are deleted, and a new code signs nobody out. The setup page " +
      "has a box, \"Somebody else may have got in: end everything else of mine\". " +
      "Tick it only if someone else may have got in. If you only lost your passkeys, " +
      "leave it off, so script keys keep working. What the box does to AUTH_TOKEN: if you " +
      "sign in with tokens, the AUTH_TOKEN you have now stops working at once; to use one " +
      "again, set a value never used here before. If token sign-in is off, AUTH_TOKEN " +
      "already opens nothing, and the value you have now can never be used again; to turn " +
      "tokens on later, first set a value never used here before.",
    makeCodeButton: "Get a setup code",
    // Word for word the same as connectExisting.signInButton: it is the same
    // act with the same consequence, and two labels would read as two things.
    signInButton: "Sign in with Cloudflare",
    waitingLede:
      "Finish signing in to Cloudflare in the browser window that just opened, " +
      "then come back here.",
    pickBrainLedeOne: "Choose it to get a setup code for it.",
    pickBrainLedeMany: "Choose the one you can't sign in to.",
    addressTitle: "What's your Brain Locker's address?",
    addressLede: "We couldn't find it in that account. Enter its address to get a setup code for it.",
    addressLedeManual: "Enter the address of the Brain Locker you can't sign in to.",
    workingTitle: "Getting a setup code",
    workingStep: "Saving a new code in your Cloudflare account",
    codeTitle: "Your setup code",
    codeLede:
      "Open the setup page, paste this code and create a passkey. Then add a " +
      "second passkey as a backup, on another device or a security key.",
    codeLabel: "Setup code, works once",
    codeNotice:
      "It can take about a minute to start working. It is shown only here: if " +
      "you lose it, \"Lost access?\" in this app gives you another one.",
    openSetup: "Open the setup page",
    leave: "Leave this screen",
    passkeyMade: "I made my passkey, continue",
  },
  passwordChangedElsewhere: {
    title: "Your password was changed on another computer",
    lede:
      "Your Brain Locker has a new password, so the one saved on this computer " +
      "no longer opens it. Nothing was lost and nothing was deleted. This " +
      "computer just needs the new one.",
    body:
      "You'll find it wherever you saved it when you changed it. It's the same " +
      "Brain Locker at the same address.",
    findAgain: "Find a different Brain Locker",
    findAgainHint:
      "Signs in to Cloudflare and looks for it, in case you're connecting to a " +
      "different one now.",
    footnote:
      "Don't have the new one, or didn't change it yourself? \"Lost access?\" gets " +
      "you a setup code to sign in with a passkey. Then turn off token sign-in in " +
      "your dashboard's settings, and no password opens it any more.",
  },
  cloudflare: {
    title: "Create or connect your Cloudflare account",
    lede:
      "Cloudflare will host this new Brain Locker in an account you control. Sign in to an existing Cloudflare account, or create a free one in the browser window that opens.",
    signIn: "Open Cloudflare to create my Brain Locker",
    footnote: "Cloudflare handles the sign-in. This app never sees your Cloudflare password.",
    waitingTitle: "Finish signing in in your browser",
    waitingLede:
      "Complete the sign-in or account creation in the browser window. When it is finished, return here.",
    watchingSignIn: "Waiting for Cloudflare sign-in to finish",
    pickerTitle: "Choose a Cloudflare account",
    pickerLede: "Choose the account that will own and host this Brain Locker.",
  },
  /**
   * The two `start_provisioning` preflight guards (#P0-1): a Brain Locker
   * already proven to exist on the chosen account, or a fixed resource name
   * already taken by something unproven. Neither screen ever mutates anything
   * - that is the whole point of the guard they render for.
   */
  guard: {
    existingBrainTitle: "We found your existing Brain Locker",
    existingBrainConnect: "Connect to it",
    conflictTitle: "That name is already in use",
    conflictChooseAnother: "Choose another account",
  },
  progress: {
    title: "Creating your Brain Locker",
    lede: "This usually takes a few minutes. Keep this window open while we create your Brain Locker; we'll show each step as it finishes.",
    stepSpace: "Preparing your Cloudflare account",
    stepMemory: "Creating secure memory storage",
    stepRecall: "Preparing search for your memories",
    stepFinish: "Final checks",
    /** Appended after the step label as `${label}: ${word}` for a screen
     *  reader - the icon swap alone (bullet/spinner/check/bang) says nothing
     *  to VoiceOver (#P0-7). */
    stepInProgress: "in progress",
    stepDone: "done",
    stepFailed: "failed",
  },
  tools: {
    title: "Connect AI apps",
    lede: "Connect any AI apps you use now, or skip this step and add them later. Each connected app can use the same Brain Locker.",
    autoSetup: "Adds this computer's connection details to the app automatically.",
    notOnComputer: "Not installed on this computer. You can connect it later from Connections.",
    doneRestart: "Done. Restart the tool to start using your Brain Locker.",
    cliSub: "Optional: lets scripts and developer tools on this computer use your Brain Locker.",
    setupCli: "Set up CLI",
    settingUp: "Setting up…",
    cliDone: "Done. It's installed and ready to use.",
    keyTitle: "Key for scripts",
    keyNote:
      "Automatic session saving and the Brain Locker CLI use a key of their own, not your sign-in. Make one in your dashboard under Settings, Backup, Keys for scripts. Tick Read notes, Add and change notes, and Move notes to the trash. Then paste it here.",
    keySave: "Save key",
    keySaved: "Key saved on this computer.",
    keyAlready: "A key is saved on this computer. Paste a new one to replace it.",
    keyNotAKey: "That isn't a key for scripts. Copy the whole key, starting with sbk_, and paste it again.",
    cliNeedsKey: "This needs a key for scripts first. Save one above, then click Set up CLI again.",
    cliOtherBrain:
      "The Brain Locker CLI on this computer is set up for a different Brain Locker ({host}). Switch it to this one?",
    cliOtherBrainHooks: "Automatic session saving on this computer will also use this Brain Locker.",
    cliSwitch: "Switch",
    cliKeep: "Keep the current one",
    cliKept: "Left as it was. The CLI still uses the other Brain Locker.",
    installing: "Installing…",
    installed: "Installed ✓",
    cliDoneHere:
      "Done. It's installed inside the Brain Locker app's own folder: {location}. Nothing else on this computer was changed.",
    cliInstalling: "Installing… this can take a minute.",
    cliOffline:
      "Your connection details were saved, but the download didn't finish. Check your internet connection and try again.",
    cliNeedsMac:
      "Your connection details were saved. Installing this needs macOS 13.5 or later, so it wasn't installed on this Mac. Your Brain Locker still works in the app.",
    cliNeedsLinux:
      "Your connection details were saved. Installing this needs a newer version of Linux than this computer has, so it wasn't installed. Your Brain Locker still works in the app.",
    cliCantRun:
      "Your connection details were saved. This can't run on this computer, so it wasn't installed. Your Brain Locker still works in the app.",
    cliFailed:
      "Your connection details were saved, but it couldn't be installed this time. Your Brain Locker still works in the app. Try again.",
    notAvailable: "Not available",
    pasteInSettings: "Copy the link, then paste it under connectors in settings.",
    claudeCode: "Claude Code",
    cursor: "Cursor",
    devin: "Devin",
    codex: "Codex CLI",
    opencode: "OpenCode",
    saveSessions: "Save my sessions automatically",
    saveSessionsHint:
      "When you connect an app below, it also recalls what it needs from your Brain Locker at the start of each session and saves a short summary when the session ends. This sends text from your conversations to your own Brain Locker.",
    saveSessionsDownload: "The first time, Connect downloads a one-time component this needs (about {mb} MB).",
    saveSessionsNeedsMac: "Automatic session saving needs macOS 13.5 or later, so it's switched off on this Mac. Everything else works.",
    saveSessionsNeedsLinux: "Automatic session saving needs a newer version of Linux than this computer has, so it's switched off. Everything else works.",
    saveSessionsCantRun: "Automatic session saving can't run on this computer, so it's switched off. Everything else works.",
    runtimeSettingUp: "Setting up… (one-time, about {mb} MB)",
    runtimeProgress: "Setting up… {percent}% (one-time, about {mb} MB)",
    doneWithHooks: "Done. Restart the tool. It will recall your context when a session starts and save the session when it ends.",
    hooksOffline:
      "Connected. Automatic saving needs a one-time download that didn't finish. Check your internet connection and click Connect again.",
    hooksNeedsNewerMac:
      "Connected. Automatic session saving needs macOS 13.5 or later, so it wasn't turned on. Everything else works.",
    hooksNeedsNewerLinux:
      "Connected. Automatic session saving needs a newer version of Linux than this computer has, so it wasn't turned on. Everything else works.",
    hooksCantRun:
      "Connected. Automatic session saving can't run on this computer, so it wasn't turned on. Everything else works.",
    hooksFailed: "Connected, but automatic saving couldn't be set up this time. Click Connect again to retry.",
    hooksNeedsAttention:
      "Connected. Automatic saving wasn't turned on: one of this tool's settings files has something this app can't safely change, so it was left exactly as it is. Everything else works.",
    hooksOtherBrain:
      "Connected. Automatic saving wasn't turned on: this computer already saves sessions to a different Brain Locker, and that setting was left as it is. To use this Brain Locker instead, save a key for scripts above, choose Switch, then click Connect again here.",
    hooksNeedsKey:
      "Connected. Automatic saving wasn't turned on yet: it needs a key for scripts. Save one above, then click Connect again here.",
    connectAgain: "Connect again",
    cliTitle: "Brain Locker CLI",
    chatgpt: "ChatGPT",
    claudeWeb: "Claude (web & desktop)",
  },
  details: {
    title: "Connections",
    lede:
      "This window is where you connect things to your Brain Locker. " +
      "Your memories themselves live in the dashboard, which opens in its own window.",
    notSetupTitle: "Not set up yet",
    notSetupLede: "Finish creating or connecting your Brain Locker first. Connection details will appear here when setup is complete.",
    addressLabel: "Your Brain Locker address",
    addressDesc: "Your private web dashboard, and where you connect new tools. Save it somewhere safe.",
    mcpLabel: "Your connection link (for AI tools)",
    mcpDesc: "Paste this into any AI tool that supports connectors.",
    forOwner:
      "This is for whoever set this Brain Locker up, and needs their Cloudflare account. If that isn't you, ask them.",
    accessLabel: "Lost access?",
    accessDesc:
      "If you can't sign in, get a one-time setup code and create a new passkey " +
      "in your browser. You need the Cloudflare account this Brain Locker lives in.",
    accessButton: "Get a setup code",
    disconnectLabel: "Disconnect your AI tools",
    // Not "this closes all of it at once". Tools set up by pasting a password
    // or key signed in nowhere, so this route cannot reach them at all.
    disconnectDesc:
      "AI tools that signed in through your connection link were each given " +
      "their own access. This closes all of those at once. Anything you connected " +
      "by pasting a password, token or key isn't affected: remove script keys, or " +
      "turn off token sign-in, in your dashboard's settings. Your memories stay as " +
      "they are.",
    disconnectButton: "Disconnect AI tools…",
    disconnectConfirmDesc:
      "Every AI tool that signed in through your connection link, on this " +
      "computer and any other, will need connecting again, and each one " +
      "will ask you to sign in when you do.",
    disconnectConfirm: "Yes, disconnect them all",
    disconnectKeep: "Keep them connected",
    disconnectWorking: "Disconnecting…",
    disconnectDone: "Disconnected. Each tool will ask to be connected again the next time you use it.",
    disconnectDoneNone:
      "No tool had signed in through your connection link, so there was nothing " +
      "to close here. Tools that use a pasted password, token or key are not affected.",
    disconnectFailed:
      "Some AI-app connections could not be closed. Connections already closed stay closed. Try again to close the remaining connections.",
    disconnectNotLogged: "The activity log could not be written, so this is not in it.",
    connectToolsTitle: "Connect your AI tools",
    connectToolsDesc:
      "Tools on this computer connect with one click. For anything else, " +
      "paste your connection link into the tool's connector settings. " +
      "It will ask you to sign in the first time.",
    integrationsTitle: "Integrations",
    integrationsDesc: "Bring in notes and pages from the tools you already use.",
    navConnection: "Connection",
    navTools: "AI tools",
    navIntegrations: "Integrations",
    navComputer: "This computer",
    updateLabel: "A newer Brain Locker is available ({version})",
    updateDesc:
      "Update to get the latest improvements. Your memories, sign-in, and connected tools are kept.",
    // Read by anyone who cannot perform the update: the redeploy happens inside
    // the Cloudflare account the brain lives in, and only the person who
    // created it has one. Says who can, rather than going quiet - a member
    // whose brain is behind is missing features and deserves the reason.
    updateDescOther:
      "Whoever set this locker up needs to update it. The update runs in their " +
      "own Cloudflare account, so it isn't something this computer can do. " +
      "Nothing you've saved is affected in the meantime.",
    // The third case, and the honest version of it: this brain is running a
    // version that predates the check, so the app genuinely does not know
    // whether the person reading this created it. The button is offered anyway
    // because updating is the only thing that fixes the check - but the copy
    // must not pretend the app has confirmed anything.
    updateDescLegacy:
      "This locker is running an older version that can't yet tell this app who " +
      "you are, so the update is offered to everyone who opens this window. It " +
      "only runs in the Cloudflare account the locker was created in. If that " +
      "isn't yours, it will stop and say so. Updating once teaches this locker " +
      "to answer, and this note goes away.",
    updateButton: "Update my Brain Locker",
    updateAnywayLabel: "Update your Brain Locker",
    updateAnywayDesc:
      "This app can't see which version your Brain Locker runs. Your dashboard says when a " +
      "newer one is out. The update installs the version this app carries, so update this " +
      "app first. You need the Cloudflare account this Brain Locker lives in.",
    allSetTitle: "Your Brain Locker is ready",
    allSetLede: "Save these two links if you plan to connect more devices or AI apps. You can also find them later in this app under Connections.",
    allSetTeamLede:
      "Save these two links, then invite your team from the dashboard. Each person gets their own way to sign in.",
    teamCardLabel: "Your team's Brain Locker",
    teamCardBody:
      "You set up this team. Open the dashboard and choose Team to invite people. Each person gets their own way to sign in. Their private memories stay private; memories they choose to share are visible to the team.",
    teamCardBodyAdmin:
      "You can invite people from the dashboard's Team area. Only the person who originally set up this Brain Locker can update it or get a setup code for it, because it is in their Cloudflare account.",
    teamCardBodyMember:
      "You are connected as a team member. Your personal memories stay private. Memories you choose to share can be found by everyone on the team. Ask a team administrator for a new sign-in token if this one stops working.",
    openDashboard: "Open my Brain Locker dashboard",
    starOnGitHub: "Star on GitHub",
  },
  integrations: {
    extensionTitle: "Browser extension",
    extensionSub: "Capture any page or highlight. Paste your address and password into its setup.",
    extensionSubKey:
      "For its password, use a script key from your dashboard's settings.",
    getExtension: "Get the extension",
    obsidianTitle: "Obsidian sync",
    obsidianSub: "Keep your vault notes and your Brain Locker in sync.",
    openObsidian: "Open in Obsidian",
    getPlugin: "Get the plugin",
    connectedPlain: "Connected.",
    connectedTo: "Connected to {workspace}.",
    syncNow: "Sync now",
    syncing: "Syncing…",
    manage: "Manage",
    setUp: "Set up",
    inDashboard: "Notion, calendars and email are set up and synced in your dashboard.",
    openInBrowser: "Open dashboard",
    appsTitle: "Apps",
    back: "All integrations",
    categoryKnowledge: "Knowledge",
    categoryCalendar: "Calendars",
    categoryEmail: "Email",
    categoryOther: "Other",
  },
  logout: {
    button: "Log out of this computer",
    confirm: "Yes, log out",
    keep: "Keep me signed in",
    desc:
      "You can reconnect with the address and the way you sign in: a passkey, a password, or your team sign-in token.",
  },
  workerUpdate: {
    title: "Update your Brain Locker",
    ledeWithVersion:
      "A newer version of your Brain Locker (version {version}) is ready to install. " +
      "Your memories, sign-in, and connected tools are all kept. Nothing is reset.",
    ledeGeneric:
      "This installs the version of Brain Locker that this app carries. " +
      "Your memories, sign-in, and connected tools are all kept. Nothing is reset.",
    notice: "You'll sign in to Cloudflare once to authorize the update. It takes about a minute.",
    signInUpdate: "Sign in and update",
    waitingLede:
      "Finish signing in to Cloudflare in the browser window that just opened, then come back here.",
    updatingTitle: "Updating your Brain Locker",
    updatingLede: "This usually takes a minute. Keep this window open while the update finishes.",
    stepMemory: "Updating your memory store",
    stepRecall: "Refreshing smart recall",
    stepFinish: "Finishing up",
    doneTitle: "Your Brain Locker is up to date",
    doneLede:
      "Everything's on the latest version. Your memories, sign-in, and connected tools are unchanged.",
    // Shown only to the owner, only when the update crosses a major version
    // (UX-D.1). Each line must stay true of what that version actually ships.
    whatsNew: {
      title: "What's new in 4.0",
      undo: "Every change to a memory is now kept, so you can undo it, yourself or by asking your AI.",
      trash: "Forgotten memories wait in the trash for 14 days before they are removed for good.",
      notRecorded: "Edits made before this update were not recorded, so undo starts from today.",
    },
    // The Done screen's own line, separate from the block above. Reads the
    // freshly-updated brain's actual retention setting when it can; {days}
    // falls back to the shipped default of 14 if that read fails.
    doneMajorLine: "Forgotten memories now wait in the trash for {days} days, and changes can be undone from now on.",
    doneRebuild:
      "One step is left: search by meaning needs a rebuild. Until then, search finds memories by their words only. " +
      "In Advanced Settings, open Matching and choose Rebuild search data.",
    doneRebuildTokensOff:
      "One step is left: search by meaning needs a rebuild. Until then, search finds memories by their words only. " +
      "This app can only do that with a token: turn token sign-in on in your dashboard, under Settings, Sign-in, Token sign-in, and connect this app again with your token. " +
      "Then open Matching in Advanced Settings and choose Rebuild search data.",
    openAdvanced: "Open Advanced Settings",
  },
  email: {
    subject: "Your Brain Locker details",
    bodyAddress: "Your Brain Locker address (your private dashboard):",
    bodyMcp: "Your connection link (paste into AI tools that support connectors):",
  },
  mascot: {
    dismiss: "Dismiss",
    welcome: {
      intro: "Hi, I'm Ridge, extra memory, at your service. Pick a door below to start.",
      guard: "Already have a locker? That button's yours. The other one starts a new locker.",
    },
    cloudflare: {
      why: "The one real account you need: Cloudflare, free, and genuinely yours.",
      waiting: "Take your time in the browser, I'll be here when you're back.",
      pickerWhy: "A few accounts here, choose carefully since this really builds there.",
    },
    progress: {
      intro: "Building your space now, the one step where you actually get to wait.",
    },
    tools: {
      intro: "Got Claude Code or Cursor? One click hooks them up. Otherwise, just one link.",
    },
    details: {
      allSetSolo: "You're all set. Save these two links, you'll find them again in Connections.",
      allSetTeam: "Your team locker's ready. Grab the links, invite people from the Team tab whenever.",
      allSetMember: "You're in. Your memories stay private until you choose to share them.",
    },
    connect: {
      fork: "Is this yours? Sign in with Cloudflare below and we'll find it. Invited? Use your token.",
    },
    discover: {
      searching: "Poking around your Cloudflare account for anything locker-shaped.",
    },
    brainPicker: {
      one: "Found one, is this it? If not, the manual option's just below.",
      many: "A few turned up, the address is what tells them apart.",
    },
    unlock: {
      hint: "Your password goes here, or your invite token, if you're joining a team.",
    },
    manualEntry: {
      combined: "Paste the address exactly. Got a token too? It goes in the password box below.",
      insecureHttp: "That's http, not https: easy typo. Add the 's' and you're good to continue.",
    },
    existingTeam: {
      repeatQuestion: "Seeing this again? You may have answered elsewhere, it hasn't reached this locker yet.",
    },
    rotation: {
      intro: "Nothing's lost, a setup code gets you right back in. I'll go quiet from here.",
    },
    error: {
      provisioningHonest: "Uh-oh, stopped partway: parts may exist. Retry's fine; dashboard if it repeats.",
      wrongCredentialMemberAware:
        "No match: old token, or a small typo? Invited to a team? Ask your admin for a new one.",
      cfSignIn: "Cloudflare said no, let's try signing in again. Nothing's been touched yet.",
      discoverFailed: "Auto-search came up empty, the manual box below works just as well.",
      staleLocal: "Your locker got a new password elsewhere. Nothing broke, just needs it here too.",
      disconnectPartial: "Some didn't close, but the ones that did stay closed. Retry chases the rest.",
      clipboard: "Copy didn't take, just this once, select the text and grab it by hand.",
    },
  },
};
