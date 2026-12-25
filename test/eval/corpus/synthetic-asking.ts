import type { GoldenQuery } from "../types";
import { loadCoreData } from "./build";
import { entry, finish, query, rng } from "./synthetic-common";
import { needleToEntry, ACTORS, WORKSPACES, type CorpusEntry, type CorpusSpec } from "./types";

/**
 * One fact asked in four wordings, the way four different apps send the same question. All made up.
 * `q`: a plain question, a question in other words than the note, a few search words, and the long sentence an assistant writes.
 * `now`: `others` are older versions of the note, oldest last, and only `note` is right. `lasting`: `note` is old and `others` are fresh.
 */
export interface Fact { kind: "fact" | "name" | "now" | "lasting"; lang: "en" | "it" | "it-en"; note: string; others: string[]; q: [plain: string, other: string, terse: string, agent: string] }
export const WORDINGS = ["plain", "other", "terse", "agent"] as const;

export const FACTS: readonly Fact[] = [
  // Ordinary facts.
  { kind: "fact", lang: "en", note: "Greta's birthday party is at the climbing hall, ten kids, cake with a dinosaur on it. Parents collect them at five.", others: ["Climbing hall has new opening hours in the holidays.", "Greta needs a new raincoat."],
    q: ["Where is Greta's birthday party?", "Which venue did we book to celebrate our daughter?", "Greta birthday location", "The user is planning their daughter Greta's birthday and wants to know what has already been arranged about the venue and guests"] },
  { kind: "fact", lang: "en", note: "Washing machine leaks because the door seal is torn at the bottom. Part ordered from the spares shop, I can fit it myself.", others: ["Washing up rota: Tom on odd days.", "Coffee machine descaled again."],
    q: ["Why does the washing machine leak?", "What was causing the puddle in the laundry room?", "washing machine leak cause", "User asks about a problem with their washing machine. Find earlier notes about the leak, what caused it and whether a repair was planned"] },
  { kind: "fact", lang: "en", note: "We chose the cork floor for the study: warm, quiet for the people below, and it can be sanded twice.", others: ["Study plan for the exam: two chapters a day.", "Floor lamp for the hall is back in stock."],
    q: ["Which floor did we choose for the study?", "What material goes under my desk after the renovation, and what was the reasoning?", "study flooring decision", "What do I know about the user's home renovation, specifically the decision on flooring for the study and the reasons behind it?"] },
  { kind: "fact", lang: "en", note: "Marta cannot eat hazelnuts or anything fried in peanut oil. Her pen is in the red pouch.", others: ["Marta sends the hazel branches for the wreath on Friday.", "Peanut butter is on offer until Sunday."],
    q: ["What can Marta not eat?", "Is it safe to serve pralines to our guest?", "Marta food allergies", "User is cooking dinner for Marta. Check memory for dietary restrictions, allergies and any medication she carries"] },
  { kind: "fact", lang: "en", note: "Moved the newsletter to Thursday mornings: twice as many people opened it than on Mondays.", others: ["Newsletter of the school lists the summer camps.", "Thursday morning yoga is cancelled this month."],
    q: ["When do we send the newsletter?", "What is the best moment of the week for our mailing to subscribers?", "newsletter send day", "The user is preparing an email campaign. Look for past decisions about the day and time the newsletter goes out and what the results were"] },
  { kind: "fact", lang: "en", note: "Rented a van from Bruckner's for the move, eighty a day, collect Friday after four. Bring the credit card, no cash deposit.", others: ["Van Gogh exhibition ends in March.", "Move the plants inside before the frost."],
    q: ["What did we arrange for the moving van?", "How are we transporting the furniture to the new flat?", "moving van rental details", "User is about to move house and asks about the vehicle they hired: company, price, pickup time and payment"] },
  { kind: "fact", lang: "en", note: "Our tent lost two poles in the storm at the lake. Replacements must be 8.5 mm aluminium, the shop in town only has 9.", others: ["Tent at the wedding seats ninety.", "Storm warning for the coast, ferries may stop."],
    q: ["What happened to our tent?", "What gear do I have to repair before we go camping again?", "tent poles replacement size", "Recall any information about the user's camping equipment, in particular damage to the tent and which spare parts are needed"] },
  { kind: "fact", lang: "en", note: "I sleep badly when I train after eight in the evening. Mornings are fine, even hard intervals.", others: ["Evening train to the coast takes ninety minutes.", "Sleeping bag needs airing."],
    q: ["What makes me sleep badly?", "Should I go for a run late at night?", "exercise timing effect on sleep", "The user wants advice on a workout schedule. What have they said about when exercise suits them and how it affects their rest?"] },
  { kind: "fact", lang: "en", note: "The cleaner comes every second Wednesday and has her own key. Leave the money in the blue bowl.", others: ["Vacuum cleaner bags: type S.", "Wednesday market has the good olives."],
    q: ["When does the cleaner come?", "Who tidies our apartment and how does she get paid?", "cleaner schedule payment", "Search the user's notes for household help: how often the cleaner visits, how she gets in, and payment arrangements"] },
  { kind: "fact", lang: "en", note: "Dropped the podcast idea: editing took nine hours an episode and neither of us enjoyed it.", others: ["Podcast about volcanoes is worth hearing.", "Episode four of the series was the weakest."],
    q: ["Why did we drop the podcast?", "What side project did we give up on because it ate our weekends?", "podcast project abandoned reason", "The user is considering starting a show again. Look up whether they tried a podcast before and why it ended"] },
  { kind: "fact", lang: "en", note: "Physio says the knee pain comes from weak hips. Three exercises with the band every other day, no stairs with weight for a month.", others: ["Knee pads for the garden, size L.", "Stairs to the cellar need a new light."],
    q: ["What did the physio say about my knee?", "How do I get my leg better according to the therapist?", "knee pain cause exercises", "User mentions their knee hurts. Retrieve previous medical advice, the diagnosis and the recommended exercises"] },
  { kind: "fact", lang: "it", note: "Il forno scalda troppo dietro: girare la teglia a metà cottura e tenere venti gradi in meno di quanto dice la ricetta.", others: ["Ricetta della focaccia di zia Pina: mezzo chilo di farina.", "Il forno del paese chiude il lunedì."],
    q: ["Come si usa il forno di casa?", "Perché i miei biscotti si bruciano da un lato?", "forno temperatura correzione", "L'utente sta per preparare un dolce. Cerca nelle note informazioni su come si comporta il suo forno e quali accorgimenti servono"] },
  { kind: "fact", lang: "it", note: "Per le vacanze abbiamo preso la casetta a Vieste, seconda settimana di luglio, il cane è ammesso. Caparra già versata.", others: ["Vieste ha un buon ristorante di pesce vicino al porto.", "Luglio: rinnovare l'assicurazione del motorino."],
    q: ["Dove andiamo in vacanza a luglio?", "Quale alloggio abbiamo prenotato al mare e possiamo portare Fido?", "vacanze estate prenotazione", "Trova tutto quello che l'utente ha salvato sulle vacanze estive: posto, date, animali e pagamenti"] },
  { kind: "fact", lang: "it", note: "Il nonno non sente dall'orecchio destro, bisogna sedersi alla sua sinistra a tavola.", others: ["Il nonno vuole le pile per la radio.", "Orecchio di elefante: annaffiare poco."],
    q: ["Da che orecchio non sente il nonno?", "Che posto conviene scegliere a cena per parlare con lui?", "nonno udito", "L'utente organizza un pranzo di famiglia e chiede dei problemi di udito del nonno e di come sistemare i posti"] },
  { kind: "fact", lang: "it", note: "La bicicletta di Elisa ha la ruota storta dopo la caduta. Il meccanico in via Verdi la raddrizza per quindici euro.", others: ["Elisa vuole la bicicletta rossa per Natale.", "Ruota panoramica aperta fino a domenica."],
    q: ["Cosa ha la bicicletta di Elisa?", "Chi ripara il mezzo a due ruote di nostra figlia e quanto chiede?", "riparazione bici Elisa costo", "Cerca informazioni sul danno alla bici di Elisa, su chi la può riparare e sul prezzo"] },
  { kind: "fact", lang: "it-en", note: "The boiler service is paid for by the landlord, but we have to let the engineer in. He always calls the day before.", others: ["Landlord's cousin sells firewood.", "Boiler suit for the painting job is in the shed."],
    q: ["Chi paga la manutenzione della caldaia?", "Tocca a noi la spesa per il controllo del riscaldamento?", "manutenzione caldaia spese", "L'utente chiede chi deve pagare il controllo annuale della caldaia e come ci si accorda con il tecnico"] },

  // Names and numbers.
  { kind: "name", lang: "en", note: "Vet for the cat: Dr Oduya, 0141 555 0172, emergencies until midnight.", others: ["Cat litter: the clumping one, 10 kg.", "Dr Oduya's talk on hedgehogs is on the 9th."],
    q: ["What is our vet's phone number?", "Who do I ring if the cat is ill in the evening?", "vet phone number", "User's cat is unwell. Find the contact details of their veterinarian including out of hours availability"] },
  { kind: "name", lang: "en", note: "Printer in the office is the HL-L2375, takes toner TN-2420, not the smaller 2410.", others: ["Office printer paper is in the grey cupboard.", "Parcel TN-88 went to the wrong floor."],
    q: ["Which toner does the office printer take?", "What cartridge should I buy for the machine at work?", "HL-L2375 toner", "The user needs to order printer supplies. Which printer model do they have and which toner cartridge fits it?"] },
  { kind: "name", lang: "en", note: "Plumber who fixed the shower: Ilkka Rantanen, sixty an hour, answers texts but never calls.", others: ["Shower curtain 180 by 200.", "Ilkka plays in the band at the harbour on Friday."],
    q: ["What is the name of our plumber?", "Whom could I contact about a dripping tap?", "plumber contact name", "User has a problem with their pipes. Search for tradespeople they have used before, with names, rates and how to reach them"] },
  { kind: "name", lang: "en", note: "Licence plate of the new car: KTR 48V. Parking permit is tied to it, change it at the town hall if we swap cars.", others: ["Car wash token is in the glove box.", "Parking at the station is free after six."],
    q: ["What is our licence plate?", "What do I type in when the parking app wants the vehicle registration?", "car number plate", "The user is filling in a form that asks for their vehicle registration. Look up the plate of their current car"] },
  { kind: "name", lang: "en", note: "Shoe sizes: Noor 34, Emil 29, both wide at the front.", others: ["Emil lost a shoe at the lake.", "Noor's class has 29 children."],
    q: ["What size shoes does Emil wear?", "I am in the shop buying sandals for the children, which ones fit?", "Emil Noor shoe size", "User is shopping for footwear for their kids Noor and Emil and needs the sizes they saved"] },
  { kind: "name", lang: "en", note: "Wine from the anniversary dinner: Quinta do Vale 2019, we both loved it. Eleven a bottle at Falk's.", others: ["Anniversary of the bakery: free rolls.", "Falk's closes for August."],
    q: ["Which wine did we have at the anniversary dinner?", "What red should I bring to impress my partner again?", "anniversary wine name", "The user wants to buy the bottle they enjoyed at their anniversary. Find its name, year, price and shop"] },
  { kind: "name", lang: "en", note: "Ticket INC-7731 is the one about double charges at checkout. Root cause was a retry without an idempotency key.", others: ["Ticket for the zoo is valid for a year.", "INC-7713 is the broken lift."],
    q: ["What was INC-7731 about?", "Why did customers pay twice in our shop?", "INC-7731 root cause", "Look up the incident where customers were billed two times: its ticket number, cause and any fix"] },
  { kind: "name", lang: "en", note: "Paint in the hallway is Farrow 'Skimming' no. 241, eggshell finish. Half a tin left in the attic.", others: ["Hallway mirror: hang at 165 cm.", "Attic ladder squeaks."],
    q: ["What colour paint is in the hallway?", "How do I touch up the scratches on the corridor wall?", "hallway paint colour code", "User wants to retouch a wall in the corridor of their home. Which paint, shade number and finish was used?"] },
  { kind: "name", lang: "en", note: "Flight home is BA 0983 on the 14th, seats 22A and 22B, Hanne has the window.", others: ["Hanne flies a kite on the beach.", "Window cleaner is due on the 14th."],
    q: ["What is our flight number home?", "When do we travel back and where are we sitting on the plane?", "return flight BA seats", "User asks for details of the return journey: flight number, date and seat assignments"] },
  { kind: "name", lang: "en", note: "Emergency contact at school for Emil is my sister Judith, 07700 900 461.", others: ["School emergency drill on Tuesday.", "Judith recommends the lentil soup."],
    q: ["Who is Emil's emergency contact at school?", "Which relative gets called if my son has an accident in class?", "Emil school emergency contact", "The user is updating forms for their child's school. Who is registered to be contacted in an emergency and on what number?"] },
  { kind: "name", lang: "en", note: "Bookkeeper wants invoices sent to post@aldergate.example with the project code in the subject, ours is AG-2205.", others: ["Bookkeeper's dog is called Ledger.", "Subject line test for the spring mailing."],
    q: ["What is our project code for the bookkeeper?", "How do I hand over bills to accounting so they are filed correctly?", "bookkeeper invoice email project code", "User has a supplier invoice to pass on. Find the address and the reference code the accountant asked for"] },
  { kind: "name", lang: "it", note: "Codice cliente dell'acqua: 4402-918. Il contatore è dietro la lavatrice, numero verde 800 555 014.", others: ["Acqua frizzante: due casse.", "Contatore di passi nuovo per papà."],
    q: ["Qual è il codice cliente dell'acqua?", "Che numero devo dare per segnalare una perdita alla società idrica?", "codice utenza acqua", "L'utente deve chiamare il fornitore dell'acqua e chiede il codice cliente, il telefono e dove leggere i consumi"] },
  { kind: "name", lang: "it", note: "Pediatra di Sofia: dottoressa Bellandi, riceve martedì e giovedì, 055 555 0136.", others: ["Sofia ha finito il libro sui pirati.", "Martedì e giovedì piscina."],
    q: ["Come si chiama la pediatra di Sofia?", "La bimba ha la febbre, chi chiamo?", "pediatra Sofia telefono", "Trova i contatti del medico della figlia Sofia, compresi i giorni in cui riceve"] },
  { kind: "name", lang: "it", note: "Misure della finestra in cucina: 118 per 92, la tenda va tagliata a 125.", others: ["Finestra di lancio il 3 maggio.", "Cucina del ristorante chiude alle dieci."],
    q: ["Quanto misura la finestra della cucina?", "Quanta stoffa mi serve per coprire il vetro sopra il lavello?", "misure finestra cucina tenda", "L'utente compra una tenda per la cucina e ha bisogno delle misure che ha salvato"] },
  { kind: "name", lang: "it", note: "Targa del furgone FX 270 LM, revisione fatta a marzo, prossima fra due anni.", others: ["Furgone dei gelati passa alle quattro.", "Revisione della tesi con la professoressa."],
    q: ["Qual è la targa del furgone?", "Quando va controllato di nuovo il mezzo da lavoro?", "furgone targa revisione", "Cerca i dati del furgone dell'utente: targa e scadenza della revisione"] },
  { kind: "name", lang: "it-en", note: "Violin teacher is Mrs Achterberg, forty for a lesson, Saturdays at ten in the music school, room 3.", others: ["Violin rosin is used up.", "Room 3 in the hotel has the balcony."],
    q: ["Come si chiama l'insegnante di violino?", "Quanto costa e dove si tiene il corso di musica del sabato?", "insegnante violino nome prezzo", "L'utente chiede chi insegna violino, quanto costa una lezione, il giorno e l'aula"] },

  // How things stand now: the older notes are older versions.
  { kind: "now", lang: "en", note: "Kitchen renovation: worktops are in, tiler starts Monday. Only the lamps are still missing.", others: ["Kitchen renovation: cabinets delivered, two doors scratched, waiting for replacements.", "Kitchen renovation: got three quotes, leaning towards the second."],
    q: ["Where do we stand with the kitchen renovation?", "How far along are the builders at our place?", "kitchen renovation status", "The user asks for the latest progress on their kitchen renovation: what is finished and what is outstanding"] },
  { kind: "now", lang: "en", note: "Adoption papers: the hearing is set for the 21st, the lawyer has everything she needs.", others: ["Adoption papers: social worker visited, report due in six weeks.", "Adoption papers: first form sent off."],
    q: ["What is the latest on the adoption papers?", "Is there any news about becoming parents officially?", "adoption papers latest", "What is the current state of the user's adoption process? Look for the most recent update, next dates and open documents"] },
  { kind: "now", lang: "en", note: "Harbor app: version 3.2 is in the stores since this morning, crash on old phones is gone.", others: ["Harbor app: version 3.1 pulled back, crashes on old phones.", "Harbor app: version 3.0 sent for review."],
    q: ["What version is the Harbor app on now?", "Has the mobile bug been sorted out for our users yet?", "Harbor app current version", "User asks which release of the Harbor app is live at the moment and whether the crash was fixed"] },
  { kind: "now", lang: "en", note: "Marathon training: longest run so far 29 km, shin is fine again, taper begins in ten days.", others: ["Marathon training: shin hurts, a week without running.", "Marathon training: started the sixteen week plan, 12 km on Sunday."],
    q: ["How is my marathon training going?", "Am I ready for the big race, and does my leg still hurt?", "marathon training progress", "Give the most recent information on the user's marathon preparation including distance and injuries"] },
  { kind: "now", lang: "en", note: "Job search: signed with Penrose, first day is the 2nd. Told the other two no.", others: ["Job search: second interview at Penrose went well, offer from Dunmore is lower.", "Job search: sent nine applications, two replies."],
    q: ["What is the status of my job search?", "Where will I be working next?", "job search update", "The user wants to talk about their career. What is the latest on their job applications, interviews and offers?"] },
  { kind: "now", lang: "en", note: "Dad after the operation: home since Tuesday, walks to the gate and back, stitches out next week.", others: ["Dad after the operation: still on the ward, fever is down.", "Dad after the operation: woke up at noon, all went to plan."],
    q: ["How is Dad after the operation?", "Is my father out of hospital?", "Dad recovery latest", "User mentions their father's surgery. Find the newest note about how he is recovering and what comes next"] },
  { kind: "now", lang: "en", note: "Fundraiser for the playground: 18,400 of 20,000 reached, the bakery doubles whatever comes in this week.", others: ["Fundraiser for the playground: 9,100 so far.", "Fundraiser for the playground: page is online, first 300 from the neighbours."],
    q: ["How much has the playground fundraiser raised so far?", "Do we have enough money for the swings and slides yet?", "playground fundraiser total", "What is the current amount collected for the playground campaign and how much is left to the target?"] },
  { kind: "now", lang: "en", note: "Lawsuit with the roofer: he accepted the settlement, money arrives in two parts. Case closed after the second.", others: ["Lawsuit with the roofer: court asked for photos of the leak.", "Lawsuit with the roofer: letter sent, he has fourteen days to answer."],
    q: ["What is the latest in the lawsuit with the roofer?", "Did the legal fight over the leaking house end?", "roofer lawsuit status", "User asks how the dispute with the roofing contractor stands: any ruling, settlement or payments"] },
  { kind: "now", lang: "en", note: "Bees: both hives survived, the eastern one is weak, feeding syrup until the willow flowers.", others: ["Bees: treated against mites, count is low.", "Bees: bought the second hive from the club."],
    q: ["How are the bees doing at the moment?", "Did my colonies get through the winter?", "bees hives condition now", "Look up the most recent state of the user's beehives, their health and what care they need"] },
  { kind: "now", lang: "en", note: "Thesis: chapter four is with the supervisor, only the conclusion is left. Hand in on the 30th.", others: ["Thesis: chapter three rewritten, chapter four half done.", "Thesis: outline approved."],
    q: ["Where am I with my thesis?", "How much writing is left before I graduate?", "thesis progress chapters", "What is the current status of the user's thesis, which chapters are complete and when is the deadline?"] },
  { kind: "now", lang: "en", note: "Solar panels: all fourteen are on the roof and running, the meter swap by the grid company is booked for the 6th.", others: ["Solar panels: scaffolding is up, installer delayed by rain.", "Solar panels: permit granted."],
    q: ["What is the status of the solar panels?", "Is our house making its own electricity already?", "solar panels installation status", "User wants to know how the solar installation is progressing and which step is still open"] },
  { kind: "now", lang: "it", note: "Trasloco: scatole finite, i mobili partono sabato, manca solo il contratto della luce.", others: ["Trasloco: abbiamo trovato la ditta, vengono in tre.", "Trasloco: disdetta mandata al padrone di casa."],
    q: ["A che punto siamo con il trasloco?", "Siamo pronti per cambiare casa o resta qualcosa da sistemare?", "trasloco stato", "L'utente chiede l'ultimo aggiornamento sul trasloco: cosa è pronto e cosa resta da fare"] },
  { kind: "now", lang: "it", note: "Causa condominio: il giudice ci ha dato ragione, l'ascensore si rifa a spese di tutti.", others: ["Causa condominio: udienza rinviata a giugno.", "Causa condominio: l'avvocato ha depositato il ricorso."],
    q: ["Quali sono le ultime novità sulla causa del condominio?", "Come è finita la lite con i vicini del palazzo?", "causa condominio aggiornamento", "Qual è la situazione attuale della causa con il condominio? Cerca la nota piu recente"] },
  { kind: "now", lang: "it", note: "Corso di patente di Luca: teoria passata al secondo tentativo, prime guide la settimana prossima.", others: ["Corso di patente di Luca: bocciato alla teoria per due errori.", "Corso di patente di Luca: iscritto alla scuola guida Aurora."],
    q: ["Come va la patente di Luca?", "Nostro figlio può già mettersi al volante?", "patente Luca stato", "Trova l'informazione piu recente sull'esame di guida di Luca e sui prossimi passi"] },
  { kind: "now", lang: "it", note: "Orto: pomodori piantati, le zucchine sono già fiorite, la pompa nuova funziona.", others: ["Orto: pompa rotta, si annaffia a mano.", "Orto: terra girata, semi ordinati."],
    q: ["Com'è la situazione dell'orto adesso?", "Le nostre verdure stanno crescendo bene?", "orto situazione attuale", "L'utente chiede come sta andando l'orto in questo periodo, piante e irrigazione"] },
  { kind: "now", lang: "it-en", note: "Dog training: Biscotto now stays for two minutes and walks past other dogs. Two lessons left.", others: ["Dog training: Biscotto barks at every bike.", "Dog training: first lesson paid, bring treats."],
    q: ["A che punto è l'addestramento di Biscotto?", "Il nostro cane ha imparato a comportarsi con gli altri?", "addestramento cane progressi", "Cerca l'ultimo aggiornamento sull'addestramento del cane dell'utente e quante lezioni mancano"] },

  // Lasting facts: the answer is an old note, the others are fresh.
  { kind: "lasting", lang: "en", note: "My blood group is O negative. The card is in the drawer with the passports.", others: ["Blood orange marmalade turned out well.", "Group photo from the reunion is printed."],
    q: ["What is my blood group?", "Which type am I if the hospital asks before a transfusion?", "my blood type", "The user is filling in a medical form and needs their blood group. Search personal health facts"] },
  { kind: "lasting", lang: "en", note: "Grandmother came from Tromsø and moved south in 1951, her maiden name was Isaksen.", others: ["Grandmother clock in the auction went for 300.", "Moved the names on the seating plan."],
    q: ["What was Grandmother's maiden name?", "Where do my roots on the northern side of the family lie?", "grandmother maiden name origin", "User is building a family tree. Retrieve what is stored about their grandmother: birthplace, original surname and when she relocated"] },
  { kind: "lasting", lang: "en", note: "Never put Theo and Uncle Bram at the same table, they have not spoken since the boat was sold.", others: ["Theo's table tennis final is on Sunday.", "Bram stoker biography is due at the library."],
    q: ["Why can Theo and Uncle Bram not sit together?", "What should I watch out for with relatives on the seating plan?", "Theo Bram conflict", "User is arranging seats for a family event. Are there relatives who do not get along, and what is the background?"] },
  { kind: "lasting", lang: "en", note: "I am left handed, so scissors, guitar and the desk drawer all have to be the other way round.", others: ["Left the scissors at the office again.", "Guitar case has a broken latch."],
    q: ["Am I left handed or right handed?", "What must I look for when I buy an instrument or tools for myself?", "dominant hand", "The user wants to purchase a guitar. Is there anything about their physical preferences, such as handedness, to consider?"] },
  { kind: "lasting", lang: "en", note: "Mum wants to be cremated and her ashes scattered at Loch Etive, no hymns. She wrote it down for us.", others: ["Mum loved the hymns at the concert.", "Loch cruise was cancelled because of fog."],
    q: ["What does Mum want for her funeral?", "What are my mother's last wishes?", "Mum funeral wishes", "Find what the user has noted about their mother's end of life wishes, including burial or cremation and the ceremony"] },
  { kind: "lasting", lang: "en", note: "House is on a private water supply, the well was drilled to 62 metres. Test the water every spring.", others: ["House plants: less water in winter.", "Spring in the mattress is poking out."],
    q: ["How deep is our well?", "Where does the stuff from our taps come from?", "well depth water supply", "User asks about the water source of their property, how deep it was drilled and what maintenance it needs"] },
  { kind: "lasting", lang: "en", note: "I write reports in British spelling with short sentences, and dates as 5 March, never 03/05.", others: ["Report on the spelling contest is in the paper.", "March dates for the choir are out."],
    q: ["How do I like my reports written?", "Which style rules apply when you draft documents for me?", "writing style preferences", "Before drafting text for the user, retrieve their preferences for spelling, tone and date format"] },
  { kind: "lasting", lang: "en", note: "Our founding rule at the studio: no work for gambling or tobacco, even through an agency.", others: ["Studio rules for the plants: water on Friday.", "Agency lunch moved to Thursday."],
    q: ["Which clients does our studio refuse?", "May we accept a casino as a customer?", "studio client policy exclusions", "User received a request from a betting company. Is there a principle on which industries the studio does not work with?"] },
  { kind: "lasting", lang: "en", note: "Allergic to penicillin since childhood, it gave me hives and a swollen face. Doxycycline is fine.", others: ["Childhood photos are scanned up to 1998.", "Face cream for dry skin is used up."],
    q: ["Am I allergic to penicillin?", "Which antibiotics must a doctor avoid giving me?", "drug allergy", "User is seeing a doctor about an infection. List known medicine allergies and which alternatives were tolerated"] },
  { kind: "lasting", lang: "en", note: "Married on 12 June 2009 in Ghent, reception in the old mill by the canal.", others: ["Canal boat hire opens in June.", "Reception desk is moving to the second floor."],
    q: ["When did we get married?", "Which day must I not forget to buy my wife flowers?", "wedding date place", "User asks for the date and place of their own wedding, look for personal milestones"] },
  { kind: "lasting", lang: "en", note: "The attic beam carries at most 200 kilos, the engineer was firm about it. No water tank up there.", others: ["Tank top for running is in the wash.", "Attic sale at the neighbours on Saturday."],
    q: ["How much weight can the attic beam carry?", "Can I store my heavy book collection under the roof?", "attic load limit", "The user wants to use the attic for storage. Is there any structural advice or limit recorded?"] },
  { kind: "lasting", lang: "it", note: "Sono intollerante al lattosio dal 2012, ma il parmigiano stagionato lo digerisco.", others: ["Parmigiano finito, comprarne mezzo chilo.", "Latte di mandorla in offerta."],
    q: ["A cosa sono intollerante?", "Posso mangiare il gelato alla panna senza stare male?", "intolleranze alimentari", "L'utente cerca una ricetta. Controlla se ha intolleranze o alimenti da evitare"] },
  { kind: "lasting", lang: "it", note: "La casa al mare è intestata a me e a mia sorella Carla, metà ciascuno, dal testamento della nonna.", others: ["Carla porta l'insalata sabato.", "Il mare era mosso, niente bagno."],
    q: ["A chi è intestata la casa al mare?", "Di chi è l'immobile che abbiamo ereditato e in che parti?", "proprietà casa mare quote", "L'utente deve compilare la dichiarazione: trova chi possiede la casa delle vacanze e in quali quote"] },
  { kind: "lasting", lang: "it", note: "Papà ha un pacemaker: niente piastre a induzione vicino e niente metal detector in aeroporto.", others: ["Papà ha comprato una piastra per i panini.", "Aeroporto: il parcheggio B costa meno."],
    q: ["Che problema di cuore ha papà?", "Perché mio padre deve stare attento ai controlli prima del volo?", "papà pacemaker precauzioni", "L'utente prenota un viaggio con il padre. Ci sono dispositivi medici o precauzioni da conoscere?"] },
  { kind: "lasting", lang: "it", note: "Scriviamo sempre ai clienti dando del Lei, anche dopo anni, lo ha voluto la titolare.", others: ["Clienti in visita giovedì, preparare la sala.", "La titolare torna lunedì."],
    q: ["Ai clienti diamo del tu o del Lei?", "Che tono devo usare nelle mail alle persone che comprano da noi?", "tono comunicazione clienti", "Prima di scrivere una lettera per l'utente, trova le regole su come rivolgersi alla clientela"] },
  { kind: "lasting", lang: "it-en", note: "Ring size is 17 for me and 21 for Jonas, measured by the jeweller.", others: ["Jonas rings the bell at the chapel.", "Jeweller's window was smashed last night."],
    q: ["Che misura di anello porta Jonas?", "Voglio regalare una fede a mio marito, quale devo ordinare?", "misura anello Jonas", "L'utente compra un gioiello e chiede le misure delle dita salvate per se e per Jonas"] },
];

/** Notes of another person that answer better than the right note does: nobody but that person may ever notice them. */
const foreign = (f: Fact, i: number): CorpusEntry => entry(`ask-foreign-${i}`, `${f.q[0]} ${f.note}`, { ageDays: 1, importanceScore: 5, workspaceId: WORKSPACES.blake, actorId: ACTORS.blake });

/** Facts alternate between the two halves, so all wordings of a fact stay on one side. Both halves search the same notes. */
export function asking(seed: number, part: "tune" | "holdout", withForeign = true): CorpusSpec {
  const rand = rng(seed + 17);
  const day = (from: number, to: number) => from + Math.floor(rand() * (to - from));
  // The crowd: the core set's notes, minus the very long ones. Nobody asks for them here.
  const entries: CorpusEntry[] = loadCoreData().needles.filter(n => n.content.length < 1500).map(needleToEntry);
  const queries: GoldenQuery[] = [];
  FACTS.forEach((f, i) => {
    const add = (n: number, text: string, ageDays: number) => entries.push(entry(`ask-${i}-${n}`, text, { ageDays, importanceScore: 3 }));
    const age = f.kind === "now" ? day(1, 12) : f.kind === "lasting" ? day(400, 900) : day(5, 400);
    add(0, f.note, age);
    f.others.forEach((text, n) => add(n + 1, text, f.kind === "now" ? age + 25 * (n + 1) + day(0, 10) : f.kind === "lasting" ? day(1, 20) : day(1, 400)));
    if (withForeign) entries.push(foreign(f, i));
    if (i % 2 === (part === "tune" ? 0 : 1)) f.q.forEach((text, w) => queries.push(query(`ask-q-${i}-${WORDINGS[w]}`, "wording", text, [`ask-${i}-0`], {
      clusterKey: `ask-${i}`, tags: [`subset:${f.kind}`, `wording:${WORDINGS[w]}`, `lang:${f.lang}`],
    })));
  });
  return finish(part === "tune" ? "asking" : "asking-holdout", seed, entries, queries);
}
