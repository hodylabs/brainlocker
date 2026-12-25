/**
 * What a button does stands in the page as data-onclick="openDueSheet('id')". The policy of the page (public/_headers)
 * lets no script in the page itself run, so this reads it: one call of a function of ours with plain values, and nothing else.
 */
// Every name the browser itself has, read before any other script of ours runs, so this file is the first on the page. One of
// ours with such a name does nothing, also when a later browser adds the name: the console then says "Not an action: thatName".
const BROWSER_NAMES = new Set()
for (let has = window; has; has = Object.getPrototypeOf(has)) for (const name of Object.getOwnPropertyNames(has)) BROWSER_NAMES.add(name)
// The functions a button may name: those that one of ours does name, in index.html or in a script here, and no other of the page.
// test/ui/actions.test.ts reads our buttons and says which name is missing here, and which has no button any more.
const ACTIONS = new Set(`
  addMyEmail addNetwork addOwnNetwork addPasskey addProjectAlias addSiemStream addUpdateButton againFamily aiChangeGroupAction aiChangeRelease aiChangeUndo answerClash answerFamily approveReview askAbout askConfirmPerson askDeleteFamilyNote askDisconnectAiApp askDisconnectFamilyApp askDisconnectTokenTools askErase askFinalMove askJoinLocker askPersonEmail askUndoMove autoResize
  backFamily backToMenuFromPatterns backToProjects briefResolvePattern bringBackFamilyNote bringBackFamilyVersion
  cancelBackupForm cancelFamilyEdit cancelHoldForm cancelLeaverShare cancelMerge cancelNetworkForm cancelRetentionForm cancelScriptKeyForm cancelSiemForm cancelStorageForm changeAutomaticUpdates changeHoldForm changeIntegrationLayer changeLeaverShare changeMergeTarget changeRetentionDays changeStorageKey changeTokenSignIn changeUpdateCopy checkForUpdate clearRecall clearSelection clearSettingValue closeAccountNote closeAccountSync closeAppend closeConfirm closeDueSheet closeEdit closeInstallGuide closeLedgerSheet closeLoopsSheet closeOrgPage closePatternsSheet closePerson closeSettings closeSignInInvite closeStaleSheet closeTeamPane closeTeamTokenReveal closeTrashSheet closeView closeWebhookKey confirmAddressCode confirmBulkMove confirmDeleteProject confirmMoveIntegrationMemories connect connectIntegration copyAccountSync copyBackupAddress copyBackupToken copyGoogleCallback copyInviteMessage copyReviewText copyScriptKey copySettingsCallback copySiemKey copySignInInvite copySignInLink copyStorageKey copyTeamToken copyWebhookKey createAccountSyncToken createBackupToken createScriptKey
  deleteLeaver disconnectIntegration dismissCoachMark dismissInstallNudge dismissResurface dismissReview dismissUpdateBanner downloadActivity downloadUpdateFile
  editFamilyNote emailInvite emailSignInInvite endHold exportActivityCsv exportMemories
  familyEditKey
  graphFit graphZoom
  handleHomeKey handleRecallKey
  indexRestored
  keepReviewReason
  leaveTeam linkGoogle linkOwnSignIn loadAccessLog loadFamilyRows loadGraph loadLedgerList loadLoopsQueue loadMoreActivity loadMoreLoops loadMorePatterns loadMoreStale loadMoreTrash loadProjects loadReview loadStandingFilter loadTeams logout
  mailInvite makeStorageKey markFamilyPerson
  onActorFilterChange onAiLimitToggle onAiLimitUnits onClashToggle onGraphLayerChange onHomeInput onHomeLayerChange onHomeProjectChange onLayerFilterChange onProjectAliasInput onProjectEditInput onProjectFilterChange onProjectNameInput onRecallLayerChange onSettingChange onTagChange onTimeRangeChange openAddPerson openAppend openAppendFromContent openBackupForm openCapsuleComposer openCapsuleMemory openCategory openCompanyLocker openDueSheet openFamilyItem openFamilyList openFamilyPerson openFromAllLockers openHoldForm openInstallGuideFromNudge openIntegrations openLeaverShare openLedgerEntry openLedgerSheet openLocker openLoopsSheet openMerge openMove openNetworkForm openOrgPage openPatternsSheet openPerson openProject openReadList openRebuildStop openRetentionForm openReviewTab openScriptKeyForm openSettings openSiemForm openSkillImport openStaleSheet openStorageForm openTeamDelete openTeamPane openTrashSheet openUpdateSettings openValidityLink
  passkeyNameKey pauseSiemStream pickGroupLocker pickPersonRole pressOnKey
  readAgain readTeamPeople refreshAll reloadTeamNotices removeEditTag removeFromTeam removeNetwork removeOneSignIn removePasskey removeProjectAlias removeSiemStream removeTeamMember removeWebhook renamePasskey renderAllLockers renderFamilyAddNote renderLockerPage renderLockerSettings renderPeople renderTeamAddNote replaceSettingValue resetSetting resetSettingsKeys resolveDecision resolveDue resolveLoop resolveSelectedPatterns restoreFromBackup returnLeaver returnSharedLeaver revokeAccountSyncToken revokeBackupToken rotateTeamToken runClassify runConfirmAction runDigest runOwnStorage runProjectDigest runRebuild runVectorize
  saveAccessDays saveAppRule saveAppend saveEdit saveEmailProvider saveEmailSetup saveErrorReports saveFamilyNote saveGoogleDomains saveGoogleSetup saveOwnStorage savePasskeyName saveProfileEmail saveProfileName saveProjectDetails saveSensitiveCheck saveSignInSetup saveWarningKind selectAllVisible sendAddressCode sendRecall sendRejection sendSuggestion setActivityFilter setDefaultLocker setEmailNotices setFamilyOpen setLedgerSource setLedgerState setLocale setLockerWords setLoopsDirection setMemoryView setNotificationsContentFree setPersonTeamRole setRequireSso setSignInAge setTeamInsights setTeamShareMode setTeamSuspended setTheme settingsEnterSaves showAllDigestCandidates showAllLockers showSettingsMenu showSettingsSection showUpdateCopyError signInWithPasskey snoozeDue startHold startNewLocker startRejecting startSkillForm storageKeyEdited submitHome submitLeaverShare submitMerge submitNewMember submitNewTeam submitProject submitRetention submitTeamPerson submitTeamRename submitWebhook switchEmailCodes switchEmailCodesAdmins switchLeavers switchLocker switchNetworks switchOffScriptKey switchOrgConfig switchSignInAdmins switchSignInWay switchSsoAlso switchTab switchWarnings syncHoldForm syncIntegration syncSiemForm syncStorageKey syncStorageKeys syncTeamDelete
  testEmail testErrorReports testOwnStorage testSiemStream testSignInSetup testWebhook toggleAiChanges toggleDueNote toggleHomeMode toggleInviteHelp toggleLedgerTable toggleLockerAdd toggleMemorySelection toggleNotifications toggleOwnerSignIn togglePatternSelectAll togglePatternSelection toggleProjectArchived toggleProjectCreate toggleProjectsArchived toggleSelectMode toggleSources turnOffOwnStorage turnOffRetention
  unlinkSignIn updateButtonIsThere
  withdrawReview
`.trim().split(/\s+/))
const ACTION_KINDS = ['click', 'change', 'input', 'keydown', 'submit']
const ACTION_WORD = /\s*(?:'((?:[^'\\]|\\.)*)'|(-?\d+(?:\.\d+)?)|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)|([(){}:,;]))\s*/y

/** The call in `text` as { name, args, stop }. Each value is { is } or { name } of a function, { of } the element, { event }, { words } or { fields }. */
function readAction(text) {
  // Said with the name only: what it was given can be somebody's text.
  const no = () => { throw new Error(`Not an action: ${/^\s*([\w$.]*)/.exec(text)[1]}`) }
  const words = []
  ACTION_WORD.lastIndex = 0
  while (ACTION_WORD.lastIndex < text.length) {
    const m = ACTION_WORD.exec(text)
    if (!m) no()
    words.push(m[1] !== undefined ? { is: m[1].replace(/\\(.)/g, '$1') } : m[2] !== undefined ? { is: Number(m[2]) } : m[3] ? { word: m[3] } : { sign: m[4] })
  }
  let i = 0
  const at = (sign) => words[i]?.sign === sign
  const take = (sign) => (at(sign) ? i++ : no())
  const name = () => (/^[\w$]+$/.test(words[i]?.word ?? '') ? words[i++].word : no())
  const list = (end, one) => {
    const all = []
    while (!at(end)) {
      if (all.length) take(',')
      all.push(one())
    }
    take(end)
    return all
  }
  const value = () => {
    if (at('{')) {
      i++
      return { fields: list('}', () => { const key = name(); take(':'); return [key, value()] }) }
    }
    const { is, word } = words[i++] ?? no()
    if (is !== undefined) return { is }
    if (word === 'true' || word === 'false') return { is: word === 'true' }
    if (word === 'null') return { is: null }
    if (word === 'event') return { event: true }
    if (/^this(\.(value|checked|dataset\.\w+))?$/.test(word)) return { of: word.split('.').slice(1) }
    if (word === 't' && at('(')) {
      i++
      const key = words[i++]?.is
      take(')')
      return typeof key === 'string' ? { words: key } : no()
    }
    return /^[\w$]+$/.test(word ?? '') ? { name: word } : no()
  }
  const call = { name: name(), args: (take('('), list(')', value)), stop: false }
  // "return false" after it, with or without the ;
  if (at(';')) i++
  if (words[i]?.word === 'return' && words[i + 1]?.word === 'false') {
    call.stop = true
    i += 2
    if (at(';')) i++
  }
  return i < words.length ? no() : call
}

/**
 * A function of this page that is in ACTIONS: never one of the browser, also not when a script of ours has put its own in that
 * place (fetch). What a function there is given can be anything: so none sends a setting's name as it is, or takes "asked already".
 */
function actionFunction(name) {
  const fn = Object.prototype.hasOwnProperty.call(window, name) && !BROWSER_NAMES.has(name) ? window[name] : null
  if (typeof fn !== 'function' || !ACTIONS.has(name) || /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(fn))) throw new Error(`Not an action: ${name}`)
  return fn
}

function runAction(event) {
  const el = event.currentTarget
  const text = el.getAttribute(`data-on${event.type}`)
  if (!text) return
  const { name, args, stop } = readAction(text)
  if (stop) event.preventDefault()
  const plain = (v) => v.fields ? Object.fromEntries(v.fields.map(([key, x]) => [key, plain(x)]))
    : v.of ? v.of.reduce((o, key) => o[key], el)
    : v.name ? actionFunction(v.name)
    : v.words ? t(v.words)
    : v.event ? event : v.is
  actionFunction(name)(...args.map(plain))
}

// On the way down each element gets its listener, so it runs where and when an onclick would: from the inside out,
// and not when something inside stopped the event.
for (const kind of ACTION_KINDS) {
  const have = new WeakSet()
  document.addEventListener(kind, (event) => {
    for (const el of event.composedPath()) {
      if (!el.getAttribute || have.has(el) || el.getAttribute(`data-on${kind}`) === null) continue
      have.add(el)
      el.addEventListener(kind, runAction)
    }
  }, true)
}
