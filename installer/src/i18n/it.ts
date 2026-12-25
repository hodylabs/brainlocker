import type { Messages } from "./types";

export const it: Messages = {
  common: {
    continue: "Continua",
    back: "Indietro",
    copy: "Copia",
    copied: "Copiato ✓",
    copyBoth: "Copia entrambi",
    copyLink: "Copia link",
    copyAddress: "Copia indirizzo",
    connect: "Collega",
    connecting: "Collegamento…",
    connected: "Collegato ✓",
    openSettings: "Apri impostazioni",
    emailDetails: "Invia per email",
    notNow: "Non ora",
    tryAgain: "Riprova",
    checking: "Verifica…",
    ready: "Pronto",
    notFound: "Non trovato",
    demoMode: "Modalità demo",
    appTitle: "Brain Locker",
    continueToConnectionDetails: "Continua ai dettagli di connessione",
    trySetupAgain: "Prova di nuovo la configurazione",
    skipUpdateForNow: "Salta l'aggiornamento per ora",
  },
  settings: {
    title: "Impostazioni",
    language: "Lingua",
    languageDesc: "Scegli come visualizzare l'app Brain Locker su questo computer.",
    english: "English",
    italian: "Italiano",
  },
  settingsPanel: {
    title: "Impostazioni avanzate",
    tokensOff:
      "A questo Brain Locker accedi dal browser, quindi cambia queste impostazioni nella dashboard. Fa eccezione il modello di ricerca: non si può cambiare mentre l'accesso con token è disattivato.",
    lede: "Come il tuo Brain Locker ricorda e recupera. Le modifiche valgono dalla prossima ricerca.",
    sectionRecall: "Recupero",
    sectionRemember: "Ricorda",
    sectionHistory: "Cronologia e cestino",
    sectionAi: "IA",
    sectionMatching: "Corrispondenze",
    historyReadOnly: "Solo il proprietario del Brain Locker o un amministratore può cambiare per quanto tempo il cestino conserva i ricordi o quante versioni vengono conservate.",
    historyLede: "La nuova durata del cestino vale dalla prossima pulizia, di solito durante la notte. Il nuovo numero di versioni vale per ogni ricordo alla sua prossima modifica: abbassarlo rimuove allora le versioni più vecchie, alzarlo non recupera quelle già rimosse.",
    custom: "Personalizzato",
    customNote: "Questi valori sono stati impostati fuori dall'app e non corrispondono a nessun livello. Scegliendo un livello qui sotto verranno sostituiti.",
    reset: "Ripristina il valore predefinito",
    save: "Salva le modifiche",
    cancel: "Annulla",
    unsaved: "{count} modifiche non salvate",
    unsavedOne: "1 modifica non salvata",
    saving: "Salvataggio…",
    saved: "Salvato",
    loadFailed: "Non è stato possibile caricare le Impostazioni avanzate. Chiudi questa finestra e riprova.",
    recency: {
      label: "Quanto i ricordi recenti contano più di quelli vecchi",
      desc: "I ricordi più vecchi perdono gradualmente terreno rispetto ai nuovi. Qui decidi con quanta rapidità perdono terreno e quanta protezione ottengono i ricordi consolidati e importanti.",
      levels: {
        timeless: {
          name: "Senza tempo",
          notice: "L'età conta appena. Utile se il tuo Brain Locker è soprattutto materiale di riferimento che vuoi ritrovare a prescindere da quando l'hai salvato.",
        },
        balanced: {
          name: "Bilanciato",
          notice: "Il valore predefinito. A parità vince il più recente, ma una buona corrispondenza vecchia batte comunque una debole recente.",
        },
        recent_first: {
          name: "Priorità ai recenti",
          notice: "I ricordi nuovi dominano. Utile per lavoro che cambia in fretta, al prezzo di seppellire il contesto più vecchio.",
        },
      },
    },
    variety: {
      label: "Varietà nei risultati",
      desc: "Quando più ricordi dicono quasi la stessa cosa, Brain Locker può restituirli tutti oppure distribuire i risultati.",
      levels: {
        focused: { name: "Mirato", notice: "Le corrispondenze più vicine, anche se alcune si ripetono." },
        balanced: { name: "Bilanciato", notice: "Il valore predefinito." },
        varied: {
          name: "Vario",
          notice: "Una scelta più ampia di ricordi diversi. Alcune corrispondenze molto simili vengono escluse per fare spazio.",
        },
      },
    },
    connections: {
      label: "Quanto seguire i collegamenti",
      desc: "Oltre alle corrispondenze dirette, Brain Locker può percorrere i collegamenti tra i ricordi e portare anche ciò a cui sono connessi.",
      levels: {
        off: { name: "Disattivato", notice: "Solo corrispondenze dirette." },
        nearby: { name: "Vicini", notice: "Un passo più in là. Fa emergere contesto ovvio che non avevi cercato." },
        extended: {
          name: "Estesi",
          notice: "Due passi più in là. Contesto più ricco e, di tanto in tanto, qualcosa di forzato.",
        },
      },
    },
    detail: {
      label: "Quanto dettaglio viene restituito",
      desc: "Definisce quanta parte di ogni ricordo viene inviata al tuo assistente.",
      levels: {
        compact: {
          name: "Compatto",
          notice: "Estratti brevi. Lascia più spazio nella finestra di contesto del tuo assistente.",
        },
        standard: {
          name: "Standard",
          notice: "Il valore predefinito. Testo completo per le prime corrispondenze, estratti per le altre.",
        },
        full: {
          name: "Completo",
          notice: "Più contenuto per ogni ricordo. Risposte migliori, con un consumo di contesto molto più alto.",
        },
      },
    },
    duplicates: {
      label: "Segnalazione dei salvataggi quasi duplicati",
      desc: "Quando qualcosa di molto simile è già salvato, il nuovo ricordo viene salvato e segnalato. Solo una ripetizione esatta viene bloccata.",
      note: "Vale per i nuovi salvataggi. I duplicati già presenti nel tuo Brain Locker non vengono toccati.",
      levels: {
        permissive: { name: "Permissivo", notice: "Segnala solo le corrispondenze più vicine." },
        standard: {
          name: "Standard",
          notice: "Il valore predefinito. Le ripetizioni esatte vengono bloccate, i ricordi simili segnalati.",
        },
        strict: {
          name: "Rigoroso",
          notice: "Segnala di più, a volte anche ricordi soltanto affini.",
        },
      },
    },
    compression: {
      label: "Compressione dei ricordi vecchi",
      desc: "Ogni notte, i ricordi vecchi che recuperi raramente possono essere riassunti perché la ricerca resti efficace.",
      note: "Ha effetto dall'esecuzione di questa notte. I ricordi già compressi restano compressi.",
      levels: {
        conservative: {
          name: "Conservativo",
          notice: "Protegge di più. Il tuo Brain Locker cresce e le ricerche diventano via via più lente.",
        },
        standard: {
          name: "Standard",
          notice: "Il valore predefinito. I ricordi importanti o recuperati spesso non vengono mai compressi.",
        },
        aggressive: {
          name: "Aggressivo",
          notice: "Comprime prima. Cervello più snello, ma i dettagli dei ricordi vecchi vengono riassunti via.",
        },
      },
    },
    trash: {
      label: "Per quanto tempo i ricordi dimenticati restano nel cestino",
      desc: "Un ricordo dimenticato resta nel cestino prima di essere eliminato definitivamente, così puoi ancora recuperarlo se volevi tenerlo.",
      levels: {
        short: { name: "1 settimana", notice: "Eliminato definitivamente dopo 7 giorni." },
        standard: { name: "2 settimane", notice: "Il valore predefinito. Eliminato definitivamente dopo 14 giorni." },
        long: { name: "1 mese", notice: "Eliminato definitivamente dopo 30 giorni." },
        extended: { name: "3 mesi", notice: "Eliminato definitivamente dopo 90 giorni." },
      },
    },
    versions: {
      label: "Quante modifiche vengono conservate per ogni ricordo",
      desc: "Brain Locker conserva le versioni precedenti di un ricordo, così una modifica può essere annullata. Le versioni più vecchie vengono eliminate man mano che arrivano le nuove.",
      levels: {
        brief: { name: "10", notice: "Vengono conservate le ultime 10 modifiche a un ricordo." },
        standard: { name: "20", notice: "Il valore predefinito. Vengono conservate le ultime 20 modifiche a un ricordo." },
        extended: { name: "50", notice: "Vengono conservate le ultime 50 modifiche a un ricordo." },
      },
    },
    model: {
      label: "Quale modello AI usare",
      desc: "Usato per ordinare e riassumere i tuoi ricordi. Non serve per la ricerca in sé né per gli insight che Brain Locker trae dal confronto tra i ricordi, che hanno un modello proprio qui sotto. Ogni modello elencato qui gira sul tuo account Cloudflare.",
      sizeNote: "I modelli più grandi scrivono riassunti migliori e costano più Neurons. Quelli più piccoli sono più rapidi ed economici.",
      neuronsNote: "I Neurons sono l'unità di consumo AI di Cloudflare. Il tuo piano include un'assegnazione giornaliera.",
    },
    insightModel: {
      label: "Quale modello AI usare per gli insight",
      desc: "Usato solo quando Brain Locker confronta due ricordi e scrive un insight su come si collegano. Il modello qui sopra serve per ordinare e riassumere.",
      sizeNote: "I modelli più grandi trovano insight più acuti e costano più Neurons. Quelli più piccoli sono più rapidi ed economici.",
      defaultNote: "Confrontare due ricordi è un giudizio più difficile che riassumerne uno solo, perciò qui il valore predefinito è un modello più grande di quello sopra. Poiché il confronto in sé è breve, costa comunque quasi lo stesso.",
    },
    migration: {
      lede: "Come il tuo Brain Locker legge i tuoi ricordi e li abbina a ciò che chiedi.",
      label: "Come vengono letti i tuoi ricordi",
      desc:
        "Ogni ricordo viene letto una volta quando lo salvi, e le ricerche vengono " +
        "confrontate con quella lettura. Quando una nuova versione di Brain Locker legge " +
        "in modo diverso, tutto ciò che hai già salvato va riletto.",
      entries: "{entries} ricordi salvati, tutti da rileggere.",
      entriesOne: "1 ricordo salvato, da rileggere.",
      entriesNone: "Non hai ancora salvato ricordi, quindi non c'è nulla da rileggere.",
      unknownValue: "Non ancora noto",
      storageWarning:
        "È più di quanto un account Cloudflare gratuito possa contenere per un " +
        "Brain Locker della tua dimensione. Durante la ricostruzione vengono " +
        "conservati sia i vecchi sia i nuovi dati di ricerca, così nulla va perso se si " +
        "interrompe. Ed è lì che lo spazio finirebbe. Il salvataggio di nuovi " +
        "ricordi inizierebbe a fallire. Un piano Cloudflare a pagamento lo evita.",
      upToDate: "I tuoi ricordi sono già letti come fa questa versione. Non c'è nulla da fare.",
      offer:
        "Questa versione di Brain Locker legge i ricordi in un modo nuovo. Ricostruisci i dati " +
        "di ricerca perché possa trovare ciò che hai già salvato. Gira sul tuo account Cloudflare.",
      dirtyNote: "Salva o annulla prima le altre modifiche.",
      startButton: "Ricostruisci i dati di ricerca",
      confirmTitle: "Prima di iniziare",
      confirmLead: "Finché non finisce, la ricerca è incompleta.",
      confirmBody:
        "I tuoi ricordi sono al sicuro: viene ricostruito solo ciò che il tuo Brain Locker " +
        "usa per cercare.",
      point1: "I ricordi non ancora riletti non compaiono tra i risultati.",
      point2:
        "Consuma la tua assegnazione AI giornaliera e, se finisce, si mette in pausa per oggi.",
      point3: "{chunks} parti da rileggere: circa {rounds} giri, uno dopo l'altro.",
      point4:
        "Fino alla fine non viene cancellato nulla: i vecchi dati di ricerca restano finché " +
        "non scegli tu di liberarli.",
      modelLine: "Modello: {name}",
      confirmButton: "Sì, ricostruisci",
      cancelButton: "Non ora",
      startingTitle: "Preparazione",
      startingBody:
        "Il nuovo modo di leggere i tuoi ricordi è quasi pronto; subito dopo il tuo Brain " +
        "Locker inizierà a usarlo. Di solito ci vogliono alcuni minuti. Lascia aperta questa finestra.",
      runningTitle: "Rilettura dei tuoi ricordi",
      runningBody:
        "Finché non finisce, la ricerca è incompleta. Lascia aperta questa finestra, " +
        "oppure metti in pausa e torna più tardi: in ogni caso nulla di già riletto va " +
        "perso. Il totale può salire se salvi qualcosa di nuovo durante la rilettura.",
      pauseButton: "Metti in pausa",
      pausing: "Pausa alla fine di questo giro…",
      pausedTitle: "In pausa",
      pausedBody:
        "Tutto ciò che è stato riletto è salvato. La ricerca resta incompleta finché non " +
        "continui, e continuare non costa nulla per la parte già completata.",
      progress: "{done} su {total} ricordi riletti",
      progressPending: "Rilettura in corso…",
      skipped:
        "Ricordi che non è stato possibile rileggere finora: {failed}. Vengono ritentati " +
        "mentre la rilettura continua.",
      stalledTitle: "In pausa per oggi",
      stalledBody:
        "L'assegnazione AI di oggi è esaurita. Tutto ciò che è stato fatto è salvato e " +
        "riprendere non costa nulla per la parte già completata. Torna domani, o quando la " +
        "tua assegnazione si rinnova.",
      stalledFailingTitle: "Un ricordo sta bloccando la ricostruzione",
      stalledFailingBody:
        "Lo stesso ricordo continua a non riuscire, così l'ultimo giro non ha concluso " +
        "nulla. Aspettare non cambia niente: il tentativo successivo rifarebbe esattamente " +
        "lo stesso giro. Riprova, nel caso fosse un intoppo momentaneo, oppure ricomincia " +
        "da capo per dimenticare il punto raggiunto e rileggere tutto dall'inizio.",
      resumeButton: "Continua",
      startOverButton: "Ricomincia da capo",
      startOverNote:
        "Ricominciare da capo rilegge tutti i ricordi, anche quelli già fatti, e consuma " +
        "una seconda volta la tua assegnazione AI per quel lavoro.",
      resettingTitle: "Riavvio della rilettura",
      resettingBody:
        "Il registro di ciò che è già stato riletto viene azzerato, poi la rilettura " +
        "riparte dal tuo primo ricordo.",
      interruptedTitle: "Una ricostruzione è rimasta a metà",
      interruptedBody:
        "Una ricostruzione si è fermata a metà: {done} su {total} completati. La ricerca " +
        "resta incompleta finché non finisce, e continuare non costa nulla per la parte " +
        "già completata.",
      failedTitle: "La ricostruzione si è fermata",
      failedBody:
        "I tuoi ricordi non sono stati toccati e tutto ciò che è stato riletto è salvato. " +
        "Se riprendi, non si ricomincia da zero.",
      stuckTitle: "La ricostruzione ha smesso di avanzare",
      stuck:
        "Niente è andato perso e tutto ciò che è stato riletto è salvato. Riprovare tra " +
        "qualche minuto spesso basta; se non basta, ricomincia da capo.",
      doneTitle: "Tutti i tuoi ricordi sono stati riletti.",
      doneBody:
        "La ricerca è di nuovo completa e il tuo Brain Locker abbina i ricordi nel modo nuovo.",
      freeLabel: "Libera i vecchi dati di ricerca",
      freeDesc:
        "I dati di ricerca precedenti alla ricostruzione occupano ancora spazio. I tuoi " +
        "ricordi non vengono toccati: viene rimosso solo ciò che resta dei vecchi dati di " +
        "ricerca, che il tuo Brain Locker non usa più. È il solo passaggio qui che non si " +
        "può annullare.",
      freeButton: "Libera i vecchi dati",
      freeConfirm: "Sì, liberali. So che non si può annullare",
      freeKeep: "Conservali per ora",
      freeing: "Liberazione dei vecchi dati di ricerca",
      freeingBody: "Ci vuole solo un momento.",
      freedTitle: "Tutto fatto",
      freedBody:
        "Il tuo Brain Locker legge e abbina i tuoi ricordi nel modo nuovo, e i vecchi dati " +
        "di ricerca non ci sono più. Nient'altro è cambiato.",
      loading: "Verifica di come vengono letti i tuoi ricordi…",
      loadFailed:
        "Non è stato possibile controllare le impostazioni di ricerca in questo momento. Riprova tra poco.",
      barRunning:
        "Rilettura dei tuoi ricordi: {done} su {total} completati. Le altre impostazioni " +
        "sono bloccate fino alla fine.",
      barWorking:
        "Il tuo Brain Locker è al lavoro. Le altre impostazioni sono bloccate fino alla fine.",
    },
  },
  steps: {
    navLabel: "Passaggi di configurazione",
    start: "Inizio",
    protect: "Passkey",
    signIn: "Accesso",
    find: "Ricerca",
    connect: "Connessione",
    build: "Creazione",
    tools: "Strumenti",
    details: "Dettagli",
    backTo: "Torna al passaggio {step}",
    locked: "Già fatto. La configurazione non può tornare a questo passaggio.",
    compact: "Passaggio {n} di {total}",
  },
  value: {
    statSetup: "2 minuti di configurazione",
    statCost: "Gratis per te e la tua famiglia",
    statData: "I tuoi dati, il tuo account",
  },
  welcome: {
    title: "Configura il tuo Brain Locker",
    lede:
      "Una memoria privata per le app AI che scegli. " +
      "Si trova in un account Cloudflare che controlli.",
    getStarted: "Crea un nuovo Brain Locker",
    alreadyHave: "Collega un Brain Locker che ho già",
    footnote: "Gratuito per iniziare · I tuoi dati restano nell'account Cloudflare che scegli",
  },
  audience: {
    title: "Lo userai da solo o con un team?",
    lede:
      "Scegli come prevedi di usare questo nuovo Brain Locker. Se sei stato invitato nel team di qualcun altro, torna indietro e scegli 'Collega un Brain Locker che ho già'.",
    justMe: "Solo per me",
    aTeam: "Crea un Brain Locker di team",
    existingTitle: "Userai questo Brain Locker con un team?",
    existingLede:
      "Puoi rendere questo un Brain Locker di team. Ogni persona ha ricordi privati e può scegliere cosa condividere con il team. Se scegli un team, potrai invitare persone in seguito dalla dashboard.",
    existingFootnote:
      "Questa scelta diventa permanente quando qualcuno entra nel team. I tuoi ricordi personali esistenti restano privati.",
    footnote:
      "In un Brain Locker di team, ogni persona ha il proprio accesso e ricordi privati. Le persone scelgono quali ricordi condividere con il team.",
  },
  connectExisting: {
    title: "Collegati a un Brain Locker",
    lede:
      "Incolla l'indirizzo web del Brain Locker, poi inserisci la sua password oppure il token di accesso del team presente nel tuo invito. Se accedi con una passkey, lascia vuota la seconda casella. Il collegamento salva l'accesso solo su questo computer.",
    addressPlaceholder: "Indirizzo web del Brain Locker (incolla il link ricevuto)",
    passwordPlaceholder: "Password o token di accesso del team",
    connect: "Collega questo computer",
    footnote:
      "Trovi l'indirizzo in Dettagli connessione su un altro computer, oppure nell'email di invito o di conferma.",
    chooseLede:
      "Scegli come collegarti. Se è il tuo Brain Locker, possiamo cercarlo nel tuo account Cloudflare. Se sei stato invitato a un team, usa l'indirizzo e il token di accesso del tuo invito.",
    signInButton: "Trova il mio Brain Locker in Cloudflare",
    signInHint: "Usa questa opzione solo per un Brain Locker nel tuo account Cloudflare.",
    signInFootnote:
      "Per un Brain Locker che hai configurato tu, Cloudflare ci permette di trovarne l'indirizzo. Cloudflare gestisce l'accesso; questa app non vede mai la tua password Cloudflare. Se qualcuno ti ha invitato nel suo team, non ti serve un account Cloudflare: scegli 'Ho un indirizzo o un token di accesso del team'.",
    manualButton: "Ho un indirizzo o un token di accesso del team",
    accountPickerTitle: "In quale account Cloudflare dobbiamo cercare?",
    accountPickerLede: "Scegli l'account in cui hai creato il tuo Brain Locker.",
    searchingTitle: "Ricerca del tuo Brain Locker",
    searchingLede: "Cerchiamo in questo account Cloudflare. Può richiedere fino a un minuto.",
    searchingStep: "Cerchiamo Brain Locker in questo account",
    pickTitleOne: "È questo il Brain Locker a cui vuoi collegarti?",
    pickTitleMany: "A quale Brain Locker vuoi collegarti?",
    pickLedeOne: "Sceglilo per continuare, oppure usa un indirizzo da un altro computer o invito.",
    pickLedeMany: "Scegli il Brain Locker a cui vuoi collegarti.",
    noneFound:
      "Non abbiamo trovato un Brain Locker in quell'account Cloudflare. Potrebbe trovarsi in un altro account, usare un altro indirizzo web oppure appartenere a un team che ti ha invitato. Incolla qui sotto l'indirizzo che hai ricevuto.",
    unlockTitle: "Inserisci i tuoi dati di accesso",
    unlockLede:
      "Usa la password di questo Brain Locker oppure il token di accesso del team presente nel tuo invito. Se accedi con una passkey, lascia vuota la casella. Il collegamento salva l'accesso solo su questo computer.",
    lostPassword: "Non riesci ad accedere?",
    memberTokenHelp: "Sono un membro del team. Chiedo all'amministratore un nuovo token",
    memberTokenHelpTitle: "Chiedi al tuo amministratore del team un nuovo token",
    memberTokenHelpLede: "Un token sostituito, o un account sospeso o rimosso, non può essere riparato su questo computer. Chiedi a chi ti ha invitato di emetterne uno nuovo.",
  },
  lostAccess: {
    title: "I tuoi ricordi sono al sicuro",
    lede:
      "Se non riesci ad accedere, richiedi un nuovo codice di configurazione. " +
      "Funziona una volta sola e ti permette di aggiungere una nuova passkey nel browser.",
    bodySignedIn:
      "Hai effettuato l'accesso all'account Cloudflare in cui si trova il tuo " +
      "Brain Locker, ed è questo che ti permette di rientrare.",
    bodySignIn:
      "Il tuo Brain Locker si trova nel tuo account Cloudflare, ed è questo che " +
      "ti permette di rientrare. Prima accedi lì.",
    notice:
      "Nessun ricordo viene eliminato e un nuovo codice non disconnette nessuno. La " +
      "pagina di configurazione ha una casella, \"Somebody else may have got in: end everything else of mine\" " +
      "(qualcun altro potrebbe essere entrato: chiudi tutto il resto che è mio). " +
      "Selezionala solo in quel caso. Se hai solo perso le passkey, non selezionarla: le " +
      "chiavi per gli script continuano a funzionare. Che cosa cambia per AUTH_TOKEN: se " +
      "accedi con i token, l'AUTH_TOKEN che hai ora smette subito di funzionare; per usarne " +
      "ancora uno, imposta un valore mai usato qui. Se l'accesso con token è disattivato, " +
      "AUTH_TOKEN già non apre nulla e il valore che hai ora non potrà mai più essere usato; " +
      "per riattivare i token in seguito, imposta prima un valore mai usato qui.",
    makeCodeButton: "Ottieni un codice di configurazione",
    signInButton: "Accedi con Cloudflare",
    waitingLede:
      "Completa l'accesso a Cloudflare nel browser aperto, poi torna qui.",
    pickBrainLedeOne: "Sceglilo per ottenere un codice di configurazione.",
    pickBrainLedeMany: "Scegli quello a cui non riesci ad accedere.",
    addressTitle: "Qual è l'indirizzo del tuo Brain Locker?",
    addressLede:
      "Non l'abbiamo trovato in quell'account. Inserisci l'indirizzo per ottenere " +
      "un codice di configurazione.",
    addressLedeManual: "Inserisci l'indirizzo del Brain Locker a cui non riesci ad accedere.",
    workingTitle: "Creazione del codice di configurazione",
    workingStep: "Salvataggio di un nuovo codice nel tuo account Cloudflare",
    codeTitle: "Il tuo codice di configurazione",
    codeLede:
      "Apri la pagina di configurazione, incolla questo codice e crea una passkey. " +
      "Poi aggiungi una seconda passkey di riserva, su un altro dispositivo o su " +
      "una chiave di sicurezza.",
    codeLabel: "Codice di configurazione, funziona una volta sola",
    codeNotice:
      "Può volerci circa un minuto prima che funzioni. Viene mostrato solo qui: se " +
      "lo perdi, \"Non riesci ad accedere?\" in questa app te ne dà un altro.",
    openSetup: "Apri la pagina di configurazione",
    leave: "Esci da questa schermata",
    passkeyMade: "Ho creato la passkey, continua",
  },
  passwordChangedElsewhere: {
    title: "La tua password è stata cambiata su un altro computer",
    lede:
      "Il tuo Brain Locker ha una nuova password, quindi quella salvata su questo " +
      "computer non lo apre più. Non è andato perso nulla e non è stato " +
      "cancellato nulla: a questo computer serve solo quella nuova.",
    body:
      "La trovi dove l'hai salvata quando l'hai cambiata. È lo stesso Brain " +
      "Locker, allo stesso indirizzo.",
    findAgain: "Trova un Brain Locker diverso",
    findAgainHint:
      "Accede a Cloudflare e lo cerca, nel caso tu stia collegando un Brain " +
      "Locker diverso.",
    // "non sei stato tu" era l'unico partecipio al maschile singolare rivolto
    // all'utente in tutto il catalogo: ovunque altrove l'accordo è con un
    // oggetto, mai con chi legge.
    footnote:
      "Non hai quella nuova, o non l'hai cambiata tu? \"Non riesci ad accedere?\" ti " +
      "dà un codice di configurazione per accedere con una passkey. Poi disattiva " +
      "l'accesso con token nelle impostazioni della dashboard, e nessuna password " +
      "lo aprirà più.",
  },
  cloudflare: {
    title: "Crea o collega il tuo account Cloudflare",
    lede:
      "Cloudflare ospiterà questo nuovo Brain Locker in un account che controlli. Accedi a un account Cloudflare esistente oppure creane uno gratuito nella finestra del browser che si apre.",
    signIn: "Apri Cloudflare per creare il mio Brain Locker",
    footnote: "Cloudflare gestisce l'accesso. Questa app non vede mai la tua password Cloudflare.",
    waitingTitle: "Completa l'accesso nel browser",
    waitingLede:
      "Completa l'accesso o la creazione dell'account nella finestra del browser. Quando hai finito, torna qui.",
    watchingSignIn: "In attesa del completamento dell'accesso a Cloudflare",
    pickerTitle: "Scegli un account Cloudflare",
    pickerLede: "Scegli l'account che possiederà e ospiterà questo Brain Locker.",
  },
  guard: {
    existingBrainTitle: "Abbiamo trovato il tuo Brain Locker esistente",
    existingBrainConnect: "Collegati",
    conflictTitle: "Questo nome è già in uso",
    conflictChooseAnother: "Scegli un altro account",
  },
  progress: {
    title: "Creazione del Brain Locker",
    lede: "Di solito richiede qualche minuto. Tieni aperta questa finestra mentre creiamo il tuo Brain Locker; ti mostreremo ogni passaggio quando termina.",
    stepSpace: "Preparazione dell'account Cloudflare",
    stepMemory: "Creazione dello spazio di memoria sicuro",
    stepRecall: "Preparazione della ricerca delle tue memorie",
    stepFinish: "Controlli finali",
    stepInProgress: "in corso",
    stepDone: "completato",
    stepFailed: "fallito",
  },
  tools: {
    title: "Collega app AI",
    lede: "Collega ora le app AI che usi, oppure salta questo passaggio e aggiungile più tardi. Ogni app collegata può usare lo stesso Brain Locker.",
    autoSetup: "Aggiunge automaticamente all'app i dettagli di connessione di questo computer.",
    notOnComputer: "Non installato su questo computer. Puoi collegarlo più tardi da Connessioni.",
    doneRestart: "Fatto. Riavvia lo strumento per usare il Brain Locker.",
    cliSub: "Facoltativo: permette a script e strumenti per sviluppatori su questo computer di usare il tuo Brain Locker.",
    setupCli: "Configura CLI",
    settingUp: "Configurazione…",
    cliDone: "Fatto. È installata e pronta da usare.",
    keyTitle: "Chiave per gli script",
    keyNote:
      "Il salvataggio automatico delle sessioni e la CLI di Brain Locker usano una chiave propria, non il tuo accesso. Creane una nella dashboard, in Impostazioni, Backup, Chiavi per gli script. Seleziona Leggere le note, Aggiungere e modificare note e Spostare note nel cestino. Poi incollala qui.",
    keySave: "Salva chiave",
    keySaved: "Chiave salvata su questo computer.",
    keyAlready: "Su questo computer è salvata una chiave. Incollane una nuova per sostituirla.",
    keyNotAKey: "Questa non è una chiave per gli script. Copia la chiave intera, che inizia con sbk_, e incollala di nuovo.",
    cliNeedsKey: "Prima serve una chiave per gli script. Salvane una qui sopra, poi fai di nuovo clic su Configura CLI.",
    cliOtherBrain:
      "La CLI di Brain Locker su questo computer è configurata per un altro Brain Locker ({host}). Vuoi passare a questo?",
    cliOtherBrainHooks: "Anche il salvataggio automatico delle sessioni su questo computer userà questo Brain Locker.",
    cliSwitch: "Passa a questo",
    cliKeep: "Mantieni quello attuale",
    cliKept: "Lasciato com'era. La CLI usa ancora l'altro Brain Locker.",
    installing: "Installazione…",
    installed: "Installato ✓",
    cliDoneHere:
      "Fatto. È installata nella cartella dell'app Brain Locker: {location}. Nient'altro su questo computer è stato modificato.",
    cliInstalling: "Installazione in corso… può volerci un minuto.",
    cliOffline:
      "I dettagli di connessione sono stati salvati, ma il download non è terminato. Controlla la connessione a internet e riprova.",
    cliNeedsMac:
      "I dettagli di connessione sono stati salvati. Per installarla serve macOS 13.5 o successivo, quindi non è stata installata su questo Mac. Il tuo Brain Locker funziona comunque nell'app.",
    cliNeedsLinux:
      "I dettagli di connessione sono stati salvati. Per installarla serve una versione di Linux più recente di quella di questo computer, quindi non è stata installata. Il tuo Brain Locker funziona comunque nell'app.",
    cliCantRun:
      "I dettagli di connessione sono stati salvati. Non può funzionare su questo computer, quindi non è stata installata. Il tuo Brain Locker funziona comunque nell'app.",
    cliFailed:
      "I dettagli di connessione sono stati salvati, ma questa volta non è stato possibile installarla. Il tuo Brain Locker funziona comunque nell'app. Riprova.",
    notAvailable: "Non disponibile",
    pasteInSettings: "Copia il link e incollalo nei connettori nelle impostazioni.",
    claudeCode: "Claude Code",
    cursor: "Cursor",
    devin: "Devin",
    codex: "Codex CLI",
    opencode: "OpenCode",
    saveSessions: "Salva automaticamente le mie sessioni",
    saveSessionsHint:
      "Quando colleghi un'app qui sotto, all'inizio di ogni sessione recupera dal tuo Brain Locker quello che le serve e alla fine salva un breve riepilogo. In questo modo il testo delle tue conversazioni viene inviato al tuo Brain Locker.",
    saveSessionsDownload: "La prima volta, Collega scarica un componente necessario, una volta sola (circa {mb} MB).",
    saveSessionsNeedsMac: "Il salvataggio automatico delle sessioni richiede macOS 13.5 o successivo, quindi su questo Mac è disattivato. Tutto il resto funziona.",
    saveSessionsNeedsLinux: "Il salvataggio automatico delle sessioni richiede una versione di Linux più recente di quella di questo computer, quindi è disattivato. Tutto il resto funziona.",
    saveSessionsCantRun: "Il salvataggio automatico delle sessioni non può funzionare su questo computer, quindi è disattivato. Tutto il resto funziona.",
    runtimeSettingUp: "Configurazione in corso… (una volta sola, circa {mb} MB)",
    runtimeProgress: "Configurazione in corso… {percent}% (una volta sola, circa {mb} MB)",
    doneWithHooks: "Fatto. Riavvia lo strumento. Recupererà il tuo contesto all'inizio di ogni sessione e salverà la sessione alla fine.",
    hooksOffline:
      "Collegato. Il salvataggio automatico richiede un download una tantum che non è stato completato. Controlla la connessione a Internet e fai clic su Collega di nuovo.",
    hooksNeedsNewerMac:
      "Collegato. Il salvataggio automatico delle sessioni richiede macOS 13.5 o successivo, quindi non è stato attivato. Tutto il resto funziona.",
    hooksNeedsNewerLinux:
      "Collegato. Il salvataggio automatico delle sessioni richiede una versione di Linux più recente di quella di questo computer, quindi non è stato attivato. Tutto il resto funziona.",
    hooksCantRun:
      "Collegato. Il salvataggio automatico delle sessioni non può funzionare su questo computer, quindi non è stato attivato. Tutto il resto funziona.",
    hooksFailed: "Collegato, ma questa volta non è stato possibile configurare il salvataggio automatico. Fai clic su Collega di nuovo per riprovare.",
    hooksNeedsAttention:
      "Collegato. Il salvataggio automatico non è stato attivato: uno dei file di impostazioni di questo strumento contiene qualcosa che l'app non può modificare in sicurezza, quindi è rimasto esattamente com'era. Tutto il resto funziona.",
    hooksOtherBrain:
      "Collegato. Il salvataggio automatico non è stato attivato: questo computer salva già le sessioni in un altro Brain Locker, e quell'impostazione è rimasta com'era. Per usare invece questo Brain Locker, salva una chiave per gli script qui sopra, scegli Passa a questo, poi fai di nuovo clic su Collega qui.",
    hooksNeedsKey:
      "Collegato. Il salvataggio automatico non è ancora attivo: serve una chiave per gli script. Salvane una qui sopra, poi fai di nuovo clic su Collega qui.",
    connectAgain: "Collega di nuovo",
    cliTitle: "Brain Locker CLI",
    chatgpt: "ChatGPT",
    claudeWeb: "Claude (web e desktop)",
  },
  details: {
    title: "Connessioni",
    lede:
      "Da qui colleghi le cose al tuo Brain Locker. " +
      "Le memorie vivono nella dashboard, che si apre in una finestra dedicata.",
    notSetupTitle: "Non ancora configurato",
    notSetupLede: "Prima completa la creazione o il collegamento del tuo Brain Locker. I dettagli di connessione appariranno qui al termine della configurazione.",
    addressLabel: "Indirizzo del Brain Locker",
    addressDesc: "La dashboard web privata e dove collegi nuovi strumenti. Salvalo.",
    mcpLabel: "Link di connessione (per strumenti AI)",
    mcpDesc: "Incollalo in qualsiasi strumento AI che supporta i connettori.",
    forOwner:
      "Questa parte è per chi ha configurato questo Brain Locker e richiede il suo account Cloudflare. Se non sei tu, chiedi a quella persona.",
    accessLabel: "Non riesci ad accedere?",
    accessDesc:
      "Se non riesci ad accedere, richiedi un codice di configurazione che funziona " +
      "una volta sola e crea una nuova passkey nel browser. Ti serve l'account " +
      "Cloudflare in cui si trova questo Brain Locker.",
    accessButton: "Ottieni un codice di configurazione",
    disconnectLabel: "Scollega i tuoi strumenti AI",
    disconnectDesc:
      "Gli strumenti AI che hanno effettuato l'accesso tramite il tuo link di " +
      "connessione hanno ricevuto ognuno un accesso proprio. Questa azione li chiude " +
      "tutti insieme. Ciò che hai collegato incollando una password, un token o una " +
      "chiave non viene toccato: rimuovi le chiavi per gli script, o disattiva " +
      "l'accesso con token, nelle impostazioni della dashboard. I tuoi ricordi " +
      "restano come sono.",
    disconnectButton: "Scollega gli strumenti AI…",
    disconnectConfirmDesc:
      "Ogni strumento AI che ha effettuato l'accesso tramite il tuo link di " +
      "connessione, su questo computer e su qualsiasi altro, andrà collegato " +
      "di nuovo, e ognuno ti chiederà di accedere quando lo farai.",
    disconnectConfirm: "Sì, scollegali tutti",
    disconnectKeep: "Lasciali collegati",
    disconnectWorking: "Scollegamento…",
    // Non "Scollegati.": in apertura di frase si legge prima come imperativo
    // riflessivo - "scollegati tu" - invece che come participio.
    disconnectDone:
      "Connessioni chiuse. Ogni strumento chiederà di essere collegato di nuovo " +
      "la prossima volta che lo usi.",
    disconnectDoneNone:
      "Nessuno strumento aveva effettuato l'accesso tramite il tuo link di " +
      "connessione, quindi qui non c'era nulla da chiudere. Gli strumenti che " +
      "usano una password, un token o una chiave incollati non sono interessati.",
    disconnectFailed:
      "Non è stato possibile chiudere alcune connessioni alle app AI. Quelle già chiuse restano chiuse. Riprova per chiudere quelle rimanenti.",
    disconnectNotLogged: "Non è stato possibile scrivere nel registro attività, quindi lì non risulta.",
    connectToolsTitle: "Collega i tuoi strumenti AI",
    connectToolsDesc:
      "Gli strumenti su questo computer si collegano con un clic. Per gli altri, " +
      "incolla il link di connessione nelle impostazioni del connettore. " +
      "Ti chiederà di accedere la prima volta.",
    integrationsTitle: "Integrazioni",
    integrationsDesc: "Importa note e pagine dagli strumenti che già usi.",
    navConnection: "Connessione",
    navTools: "Strumenti AI",
    navIntegrations: "Integrazioni",
    navComputer: "Questo computer",
    updateLabel: "È disponibile un nuovo Brain Locker ({version})",
    updateDesc:
      "Aggiorna per le ultime novità. Memorie, accesso e strumenti collegati restano.",
    updateDescOther:
      "Chi ha creato questo Brain Locker deve aggiornarlo: l'aggiornamento avviene nel " +
      "suo account Cloudflare, quindi non è un'operazione che questo computer " +
      "può fare. Nel frattempo nulla di ciò che hai salvato viene toccato.",
    updateDescLegacy:
      "Questo Brain Locker usa una versione più vecchia, che non sa ancora dire a " +
      "questa app chi sei: per questo l'aggiornamento viene proposto a " +
      "chiunque apra questa finestra. Viene eseguito solo nell'account " +
      "Cloudflare in cui il Brain Locker è stato creato. Se non è il tuo, si ferma e " +
      "te lo dice. Basta un aggiornamento perché il Brain Locker sappia rispondere, e " +
      "questa nota sparisce.",
    updateButton: "Aggiorna il Brain Locker",
    updateAnywayLabel: "Aggiorna il tuo Brain Locker",
    updateAnywayDesc:
      "Questa app non può vedere quale versione usa il tuo Brain Locker. La dashboard ti " +
      "avvisa quando ne esce una più recente. L'aggiornamento installa la versione contenuta " +
      "in questa app, quindi aggiorna prima l'app. Ti serve l'account Cloudflare in cui si " +
      "trova questo Brain Locker.",
    allSetTitle: "Il tuo Brain Locker è pronto",
    allSetLede: "Salva questi due link se prevedi di collegare altri dispositivi o app AI. Li potrai trovare anche più tardi in questa app, in Connessioni.",
    allSetTeamLede:
      "Salva questi due link, poi invita il tuo team dalla dashboard. Ogni persona ha il proprio modo di accedere.",
    teamCardLabel: "Il Brain Locker del tuo team",
    teamCardBody:
      "Hai configurato questo team. Apri la dashboard e scegli Team per invitare persone. Ognuna ha il proprio modo di accedere. I loro ricordi privati restano privati; i ricordi che scelgono di condividere sono visibili al team.",
    teamCardBodyAdmin:
      "Puoi invitare persone dalla sezione Team della dashboard. Solo la persona che ha originariamente configurato questo Brain Locker può aggiornarlo o ottenere un codice di configurazione, perché si trova nel suo account Cloudflare.",
    teamCardBodyMember:
      "Sei collegato come membro del team. I tuoi ricordi personali restano privati. I ricordi che scegli di condividere possono essere trovati da tutte le persone del team. Se questo token smette di funzionare, chiedi a un amministratore del team di emetterne uno nuovo.",
    openDashboard: "Apri la dashboard del mio Brain Locker",
    starOnGitHub: "Metti una stella su GitHub",
  },
  integrations: {
    extensionTitle: "Estensione browser",
    extensionSub: "Salva pagine e evidenziazioni. Inserisci indirizzo e password nella configurazione.",
    extensionSubKey:
      "Come password usa una chiave per script, dalle impostazioni della dashboard.",
    getExtension: "Ottieni l'estensione",
    obsidianTitle: "Sincronizzazione Obsidian",
    obsidianSub: "Allinea il vault Obsidian con il Brain Locker.",
    openObsidian: "Apri in Obsidian",
    getPlugin: "Ottieni il plugin",
    connectedPlain: "Collegato.",
    connectedTo: "Collegato a {workspace}.",
    syncNow: "Sincronizza ora",
    syncing: "Sincronizzazione…",
    manage: "Gestisci",
    setUp: "Configura",
    inDashboard: "Notion, calendari ed email si configurano e si sincronizzano nella dashboard.",
    openInBrowser: "Apri dashboard",
    appsTitle: "App",
    back: "Tutte le integrazioni",
    categoryKnowledge: "Conoscenza",
    categoryCalendar: "Calendari",
    categoryEmail: "Email",
    categoryOther: "Altro",
  },
  logout: {
    button: "Esci da questo computer",
    confirm: "Sì, esci",
    keep: "Resta connesso",
    desc:
      "Puoi ricollegarti con l'indirizzo e il modo in cui accedi: una passkey, una password o il token di accesso del team.",
  },
  workerUpdate: {
    title: "Aggiorna il Brain Locker",
    ledeWithVersion:
      "È disponibile una nuova versione ({version}). " +
      "I tuoi ricordi, l'accesso e gli strumenti collegati restano. Nulla viene resettato.",
    ledeGeneric:
      "Installa la versione di Brain Locker contenuta in questa app. " +
      "I tuoi ricordi, l'accesso e gli strumenti collegati restano. Nulla viene resettato.",
    notice: "Accederai a Cloudflare una volta per autorizzare l'aggiornamento. Circa un minuto.",
    signInUpdate: "Accedi e aggiorna",
    waitingLede:
      "Completa l'accesso a Cloudflare nel browser aperto, poi torna qui.",
    updatingTitle: "Aggiornamento del Brain Locker",
    updatingLede: "Di solito ci vuole un minuto. Tieni aperta questa finestra mentre l'aggiornamento termina.",
    stepMemory: "Aggiornamento deposito memorie",
    stepRecall: "Aggiornamento richiamo intelligente",
    stepFinish: "Completamento",
    doneTitle: "Brain Locker aggiornato",
    doneLede:
      "Tutto è all'ultima versione. I tuoi ricordi, l'accesso e gli strumenti collegati non sono cambiati.",
    whatsNew: {
      title: "Novità della versione 4.0",
      undo: "Ogni modifica a un ricordo viene ora conservata, così puoi annullarla, da te o chiedendolo alla tua IA.",
      trash: "I ricordi dimenticati restano nel cestino per 14 giorni prima di essere eliminati definitivamente.",
      notRecorded: "Le modifiche fatte prima di questo aggiornamento non sono state registrate, quindi l'annullamento parte da oggi.",
    },
    doneMajorLine: "I ricordi dimenticati restano ora nel cestino per {days} giorni, e le modifiche si possono annullare da ora in poi.",
    doneRebuild:
      "Manca un passo: la ricerca per significato richiede una ricostruzione. Fino ad allora la ricerca trova i ricordi solo dalle parole. " +
      "Nelle Impostazioni avanzate apri Corrispondenze e scegli Ricostruisci i dati di ricerca.",
    doneRebuildTokensOff:
      "Manca un passo: la ricerca per significato richiede una ricostruzione. Fino ad allora la ricerca trova i ricordi solo dalle parole. " +
      "Questa app può farla solo con un token: attiva l'accesso con token nella dashboard, in Impostazioni, Accesso, Accesso con token, e ricollega questa app con il tuo token. " +
      "Poi apri Corrispondenze nelle Impostazioni avanzate e scegli Ricostruisci i dati di ricerca.",
    openAdvanced: "Apri le Impostazioni avanzate",
  },
  email: {
    subject: "Dettagli del tuo Brain Locker",
    bodyAddress: "Indirizzo Brain Locker (dashboard privata):",
    bodyMcp: "Link di connessione (incolla negli strumenti AI con connettori):",
  },
  mascot: {
    dismiss: "Chiudi",
    welcome: {
      intro: "Ciao, sono Ridge, memoria extra, al tuo servizio. Scegli una porta qui sotto.",
      guard: "Hai già un Brain Locker? Quel pulsante è per te. L'altro ne crea uno nuovo.",
    },
    cloudflare: {
      why: "L'unico account vero che ti serve: Cloudflare, gratis, davvero tuo.",
      waiting: "Prenditi il tuo tempo nel browser, ti aspetto qui.",
      pickerWhy: "Ci sono più account qui, scegli con cura: la creazione parte lì per davvero.",
    },
    progress: {
      intro: "Sto creando il tuo spazio, l'unico passaggio in cui puoi finalmente aspettare.",
    },
    tools: {
      intro: "Hai Claude Code o Cursor? Un clic li collega. Altrimenti, basta un link.",
    },
    details: {
      allSetSolo: "Sei pronto. Salva questi due link, li ritrovi in Connessioni.",
      allSetTeam: "Il Brain Locker del team è pronto. Prendi i link, invita il team dalla scheda Team quando vuoi.",
      allSetMember: "Sei dentro. Le tue memorie restano private finché non scegli di condividerle.",
    },
    connect: {
      fork: "È tuo? Accedi con Cloudflare qui sotto e lo troviamo. Sei stato invitato? Usa il token.",
    },
    discover: {
      searching: "Frugo nel tuo account Cloudflare in cerca di qualcosa a forma di locker.",
    },
    brainPicker: {
      one: "Trovato uno, è questo? Se no, l'opzione manuale è proprio qui sotto.",
      many: "Ne sono comparsi diversi, l'indirizzo li distingue.",
    },
    unlock: {
      hint: "La tua password va qui, o il token d'invito, se entri in un team.",
    },
    manualEntry: {
      combined: "Incolla l'indirizzo esatto. Hai anche un token? Va nel campo password qui sotto.",
      insecureHttp: "Questo è http, non https: refuso facile. Aggiungi la \"s\" e sei pronto a continuare.",
    },
    existingTeam: {
      repeatQuestion: "La rivedi? Forse hai risposto altrove, non è ancora arrivato a questo Brain Locker.",
    },
    rotation: {
      intro: "Non hai perso nulla, un codice di configurazione ti fa rientrare subito. Da qui in poi taccio.",
    },
    error: {
      provisioningHonest: "Ops, fermato a metà: alcune parti potrebbero esistere. Riprova; dashboard se si ripete.",
      wrongCredentialMemberAware:
        "Non corrisponde: token vecchio o refuso? Se ti hanno invitato, chiedine uno nuovo al tuo admin.",
      cfSignIn: "Cloudflare ha detto no, proviamo ad accedere di nuovo. Non è stato toccato nulla.",
      discoverFailed: "La ricerca automatica non ha trovato nulla, il campo manuale qui sotto va benissimo.",
      staleLocal: "Il tuo Brain Locker ha una password nuova da altrove. Nulla si è rotto, serve solo qui.",
      disconnectPartial: "Alcune non si sono chiuse, ma quelle chiuse restano chiuse. Riprova per il resto.",
      clipboard: "La copia non è andata, stavolta seleziona il testo e prendilo a mano.",
    },
  },
};
