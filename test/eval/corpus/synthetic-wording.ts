import type { GoldenQuery } from "../types";
import { entry, finish, query, rng } from "./synthetic-common";
import type { CorpusEntry, CorpusSpec } from "./types";

/**
 * Questions whose words differ from the note that answers them. Each row is
 * [kind, question, the note that answers it, ...notes that share the question's ordinary words but do not answer it].
 * "wording" = different words, "plural" = singular against plural, "access" = "how do I get into X" against "X access".
 * Even rows are the tuning part and odd rows the holdout: every question has its own note, and both parts search all notes.
 */
type Row = readonly ["wording" | "plural" | "access", string, string, ...string[]];
const ROWS: readonly Row[] = [
  ["wording", "Why did our dog stop eating his dinner?", "Vet visit: Biscuit has a cracked molar on the left side. That is why he leaves his kibble. Extraction booked for the 14th, soft food until then.", "Dinner with the Okafors moved to Friday. They are bringing dessert, so stop at the bakery for bread only.", "Dog park closes early in winter. The gate locks at five."],
  ["wording", "How long can the baby sitter stay on weeknights?", "Marta is free Monday to Thursday until 22:30. After that she needs a taxi home, which we pay.", "Baby shower for Lena: 12 guests, stay away from balloons because of the latex allergy.", "The long table can seat ten if both leaves are in."],
  ["wording", "What was wrong with the car when it made that noise?", "Garage called about the Skoda: the rear wheel bearing was worn out, hence the humming above 60. Replaced, 240 euros, one year warranty.", "Noise complaint from number 14 about the drums. Agreed: no practice after eight.", "Car insurance renewal arrives in March. Compare three offers first."],
  ["wording", "Which doctor should I see about my back pain?", "Physio recommendation from Jonas: Dr. Amsel on Linden Street fixed his slipped disc without surgery. Takes our insurance, six week waiting list.", "Doctor Who box set is with Priya. Ask for it back before the holidays.", "I should see the exhibition about paper maps before it closes."],
  ["wording", "How do we cut down the electricity bill?", "Energy audit results: the old chest freezer in the cellar uses a third of all our power. Replacing it pays for itself in fourteen months. Standby devices come second.", "Bill wants to cut the hedge down to shoulder height. Fine with us.", "Paid the water bill twice by mistake. Refund is on its way."],
  ["wording", "Where did we hide the presents?", "Birthday surprise for Noor is behind the paint tins on the top shelf of the garage. Do not let her fetch the ladder.", "Hide and seek rules for the party: the greenhouse is off limits.", "She presents the quarterly figures on Tuesday, slides due Monday noon."],
  ["wording", "What does the landlord want us to do before moving out?", "End of lease checklist: walls white again, fill every drill hole, professional oven clean, hand over four keys. Otherwise they keep part of the deposit.", "Moving the piano needs three people and the ramp from Theo.", "Before we go out: windows shut, cat inside, alarm on."],
  ["wording", "Why was the client unhappy with the first draft?", "Feedback from Halvorsen on version one: the tone felt cold and the logo sat too small on a phone screen. They liked the colours.", "First draft of the wedding speech is in the blue notebook.", "Client lunch: Thai place, book for six, one person is vegan."],
  ["wording", "When is the best time to call grandma?", "Oma naps after lunch and plays cards on Wednesdays. Ring her between ten and noon, she picks up by the third ring.", "Best time so far on the 10k: 51:20, in light rain.", "Call the plumber again if the tap still drips on Monday."],
  ["wording", "How much did we spend on the kitchen in the end?", "Renovation final tally: cabinets 6,200, worktop 1,900, fitting 2,400, appliances 3,100. Total 13,600, which is 1,600 over plan.", "Kitchen knife set needs sharpening twice a year. The market stall does it.", "In the end we did not take the train. We spend too much on taxis."],
  ["wording", "What keeps the tomatoes from rotting at the bottom?", "Blossom end rot comes from uneven watering, not disease. Water every morning, same amount, and add crushed eggshell to the pots.", "Bottom drawer of the fridge: tomatoes do not belong there, they lose their taste.", "Rotting fence post on the north side. Replace it before autumn."],
  ["wording", "How do I make the printer work again?", "When the Brother shows offline: hold Go for seven seconds, wait for all lamps to blink, then rejoin the wifi from its menu. Works every time.", "Work again from Monday. Out of office reply must be switched off.", "Printer paper is cheaper in boxes of five reams."],
  ["wording", "Who can look after the house while we travel?", "Neighbour Ilse has a spare key and waters the plants, empties the letterbox and feeds the fish. She will not do the lawn.", "Travel adapter for Japan: two flat pins, type A.", "The house wine at Rosso is better than it looks."],
  ["wording", "What did the teacher say about our son's reading?", "Parents evening for Emil: he is two levels above his class in literacy but rushes his maths. Suggest longer chapter books.", "Reading group picked a novel by a teacher from Lagos.", "Son of the owner runs the bike shop now. Say hello."],
  ["wording", "Is there anything I must not eat while taking the pills?", "Pharmacist on the new blood pressure tablets: avoid grapefruit completely, and no liquorice. Take them with breakfast.", "Eat out on Saturday? Taking the kids means a table before six.", "Must buy: bin bags, rice, batteries."],
  ["wording", "How can the team ship faster without more people?", "Retro outcome: the biggest delay is waiting on code review, two days on average. New rule: reviews before lunch, nothing larger than 300 lines.", "Ship the parcel to Oslo by courier, not post.", "Team shirts: 14 people, sizes in the shared sheet."],
  ["wording", "What should I wear to Dana's wedding?", "Invitation for the ceremony on 6 June: dress code garden formal, no white, heels sink into the grass so bring flat shoes.", "Dana's phone number changed. New one ends in 88.", "Brake pads wear out faster in the hills."],
  ["wording", "Why did the website go down last weekend?", "Outage Saturday 02:10 to 04:35: the TLS certificate expired because the renewal job had no permission after the server move. Added an alert at 14 days.", "Last weekend of the month is the flea market.", "Website copy: change 'solutions' to 'help' everywhere."],
  ["wording", "How do I calm the children at bedtime?", "Evening routine that works for the twins: bath, one story, lamp on dim, whale sounds for twenty minutes. No screens after six.", "Children under seven ride free on the ferry.", "Calm weather needed for the drone shoot."],
  ["wording", "What is the cheapest way to reach the airport?", "Going to terminal 2: the 747 bus costs 3.20 and leaves the station every 20 minutes. The express train is 14 and only ten minutes quicker.", "Airport lounge pass expires in October.", "Best way to clean the grill: half an onion while it is hot."],
  ["wording", "How did we persuade the bank to lower the rate?", "Mortgage talk with Mrs. Lindqvist: showing her the written offer from a competitor got us from 4.1 to 3.6 percent. Ask again in two years.", "River bank walk is flooded until April.", "Heart rate zones: easy runs below 140."],
  ["wording", "What made the soup taste so good last time?", "Secret of the lentil pot: roast the cumin seeds first, and a splash of vinegar right at the finish. Everyone asked for the recipe.", "Last time I changed the air filter: 12 May.", "A good time to visit is early spring, says Paolo."],
  ["wording", "Who is allowed to approve large purchases?", "Spending rules: anything above 5,000 needs a signature from both Henrike and the finance lead. Below that, your own manager is enough.", "Large suitcase has a broken wheel. Take the grey one.", "Swimming is allowed only between the flags."],
  ["wording", "What happened to the money from the old flat?", "Proceeds of the apartment sale: 40 percent into the index fund, 30 percent for the roof, the remainder is in the savings account at Nordbank.", "Old flat screen goes to the school. They collect on Thursday.", "Money for the class trip: 45 per child, in an envelope."],
  ["wording", "How do I stop the bread from getting so dense?", "Loaf notes: my dough was under-proofed. Let it rise until doubled, about four hours in our cold kitchen, and use 75 percent water.", "Dense fog on the pass. Leave after ten.", "Stop at the bread stall before nine or it is sold out."],
  ["wording", "Which laptop did I decide against and why?", "Computer shopping: returned the Zenith 14 because its fan whined and the keyboard flexed. Kept the refurbished one with the matte display.", "Laptop bag has the hotel key card in the front pocket. Send it back.", "We decide on the school in February. Visit both."],
  ["wording", "What did my sister ask me to bring on holiday?", "Packing request from Ines for the cabin: the big board game, her hiking poles from our attic, and two kilos of proper coffee beans.", "Holiday calendar for the office is on the wall by the lift.", "Ask the museum if they lend wheelchairs."],
  ["wording", "How do I keep mice out of the shed?", "Rodent problem solved: steel wool in the gap by the door frame, seed stored in metal tins, peppermint oil once a month. No droppings since March.", "Shed roof felt: two rolls, 38 each.", "Keep out of the lower field, the bull is there."],
  ["wording", "What is the fastest way to learn the piano piece?", "Tip from my music tutor on the nocturne: hands separate for a week, then slow with the metronome at 50, adding five a day. Start from the hardest bars.", "Fastest route to the coast avoids the ring road.", "Piece of advice from Karim: never lend tools."],
  ["wording", "Why can't we use the big meeting room any more?", "Conference space on floor three is closed until August. Damp in the ceiling, builders found mould behind the panels. Book the library corner instead.", "Big thank you to the kitchen crew. Card is on my desk.", "We can't make it any earlier than three on Sunday."],
  ["wording", "How do we handle it when a customer wants their money returned?", "Refund policy: full amount within 30 days, no questions. After that, store credit only. Anything over 200 goes to Bea first.", "Customer survey: 61 answers so far.", "Bottles are returned to the shop on Saturdays, 25 cents each."],
  ["wording", "What was the name of the quiet place we stayed near the lake?", "Guesthouse Fjellro: six rooms, no television, breakfast on the jetty. The owner Solveig rows you across. Ask for the corner room.", "Place name cards for the party: 24, cream paper.", "Lake temperature was 16 degrees on Sunday."],
  ["wording", "How often should the houseplants get a drink?", "Watering plan: fern twice a week, cactus monthly, the fig only once the top of its soil is dry. Yellow leaves mean too much.", "Drink order for the picnic: 20 lemonades and 10 iced teas.", "Get the smoke alarm tested. How often is on the label."],
  ["wording", "What stopped us from hiring the second candidate?", "Interview debrief on Tomasz: brilliant engineer, but he can only start in November and will not do on-call. We went with Aylin.", "Second hand bikes: the yard sale has three.", "The rain stopped at noon so we finished the fence."],
  ["wording", "Is it safe to drink from the tap at the cabin?", "Well report for the hut: iron is high and coliform bacteria were found in the sample. Boil for three minutes or bring bottles.", "Safe word for the kids at pickup is 'pineapple'.", "Tap dance show on the 9th, two tickets."],
  ["wording", "How do I get the red wine stain out?", "Laundry trick from Aunt Rosa: salt at once, then cold sparkling water, then a paste of baking soda overnight. Never hot water.", "Wine tasting at the co-op. The red one from Navarra won.", "Get out at the stop after the red bridge."],
  ["wording", "What are we doing about the loud people upstairs?", "Agreement with the tenants on the fourth floor: they lay a thick carpet and wear slippers after ten. If it goes on, building management steps in.", "People counter at the shop door broke. Reset it.", "Loud colours do not suit the hallway."],
  ["wording", "How did the startup we backed do this year?", "Angel investment update, Kelpwise: revenue tripled to 900k, still losing money, raising again in the spring. Our share is 0.8 percent.", "Backed up the photos to the new drive this year.", "Startup sound on the old PC can be turned off."],
  ["wording", "Why do I keep waking up in the middle of the night?", "Sleep clinic: mild apnoea, eleven pauses an hour. Side sleeping and no alcohol in the evening, next check in three months.", "Middle school play is on Thursday night at seven.", "Keep the receipt for the boots."],
  ["wording", "Where can we eat with someone who can't have wheat?", "Gluten free spots that passed the test with Miriam: Casa Verde (separate fryer), the Vietnamese by the station, and Pizzeria Luma on Tuesdays.", "Wheat field maze opens in July.", "Someone left a blue scarf after the meeting."],
  ["wording", "How do we decide who gets which vacation days?", "Leave requests at the office: parents choose first for school breaks, everyone else by rotation. The sheet opens on 1 December.", "Which days are bin days? Tuesday paper, Friday the rest.", "Decide by Monday on the paint colour."],
  ["wording", "What did the inspector complain about?", "Fire safety visit: emergency exit blocked by boxes, two extinguishers past their date, no sign on the stairs. Fix within four weeks or a fine.", "Inspector Morse marathon at Dad's, bring crisps.", "Complain to the airline within seven days."],
  ["wording", "What's the trick for opening the old gate?", "The iron one at the bottom of the garden sticks: lift the latch side by a finger, push with your hip, then slide the bolt left.", "Opening hours of the tip: nine to four, closed Mondays.", "Magic trick for the party: the coin in the lemon."],
  ["wording", "How did I fix my sore knee from running?", "Patellar tendon recovery: wall sits every day, shorter strides, new shoes at 700 km. Pain free after five weeks.", "Running out of printer ink. Order black.", "Fix the date with the photographer."],
  ["wording", "What's a good gift for my boss who is leaving?", "Farewell for Petra: she loves birdwatching and gave up drinking. Idea: a year's membership at the wetlands reserve. Collect ten each.", "Leaving the tent up overnight is not allowed on the beach.", "Good boss fights in that game are at level nine."],
  ["wording", "How do we warn everybody if school is cancelled?", "Snow day procedure: the head posts in the parents channel by 06:15, then class reps phone the families without a smartphone.", "Cancelled the magazine. Last issue is June.", "Everybody pays for their own ski pass."],
  ["wording", "Why is the new phone battery dying so quickly?", "Handset drains by noon: the mail app polls every minute in the background. Set it to fetch hourly and it lasts until bedtime.", "New phone number for the dentist is on the fridge.", "Battery recycling box is next to the lifts."],
  ["wording", "What did we learn from the failed product launch?", "Post mortem for the Tidewater release: nobody had spoken to buyers since spring, and the price page went live a day late. Talk to five users before every announcement.", "Rocket launch viewing: be at the pier by five.", "Learn the names of the new neighbours."],
  ["plural", "Which services renew automatically?", "Subscription service list: the backup plan and the music plan renew by themselves in January. The others need a click.", "Church service at eleven, choir at half past ten.", "Room service stops at midnight."],
  ["plural", "What are the rules for visitors' passwords?", "Guest password rule: twelve characters, changes every Monday, printed on the card at reception.", "Rule of thumb for paint: ten square metres a litre.", "Visitor parking is behind the bakery."],
  ["plural", "Where are the spare fuses?", "Spare fuse: taped inside the lid of the meter cupboard, 10 and 16 amp.", "Spare bedroom needs a new blind, 120 wide.", "Spare time project: the model ship."],
  ["plural", "Which allergies does Milo have?", "Milo, allergy: hazelnut, confirmed by the test in May. The pen is in the red pouch.", "Milo's swimming badge: gold, sewn on the blue towel.", "Allergy season starts early this year, says the radio."],
  ["plural", "What batteries does the doorbell take?", "Doorbell battery type: CR2450, one piece, lasts about a year.", "Doorbell melody is number 6. The dog hates number 3.", "Battery for the car was replaced in November."],
  ["plural", "How do I sharpen the chisels?", "Chisel sharpening: 25 degrees on the 1000 stone, then ten strokes at 30 on the fine one, and strop.", "Sharpen the pencils before the exam, two each.", "Chisel plough for hire at the farm shop."],
  ["plural", "What are the deadlines for the grants?", "Grant deadline: arts council 3 March, city fund 20 April. Both want a budget page.", "Deadline for the crossword prize is Friday.", "Hugh Grant film night at Sofia's."],
  ["plural", "Which vaccines do we need for the trip?", "Trip vaccine: hepatitis A at least two weeks ahead, tetanus is still valid until 2031.", "Trip hazard on the stairs: loose carpet, third step.", "Need two more folding chairs for Sunday."],
  ["access", "How do I get into the storage unit?", "Storage unit access: gate code 4471, then the brass key. Open six to ten.", "Storage on the phone is full. Delete the videos.", "Unit tests take four minutes now."],
  ["access", "How do I log on to the router?", "Router admin access: 192.168.8.1 in a browser, user is admin, the word is on the sticker underneath.", "Router bit for the worktop edge: 12 mm round over.", "Log pile is dry enough to burn by November."],
  ["access", "How can I get into the boat house?", "Boat house access: ask Einar for the key, he lives in the yellow cottage. Members only after dusk.", "House boat weekend costs 480 for four.", "Boat paint must be ordered in February."],
  ["access", "How do we get into the photo archive?", "Photo archive access: sign in with the family account at the picture server, albums before 2010 are in the second library.", "Photo for the passport: grey background, no glasses.", "Archive boxes come flat, 20 to a pack."],
  ["access", "How do I get into the payroll system?", "Payroll access: request a token from Benedikt, then use the green link on the intranet. Locked from the 25th to the 28th.", "Payroll lunch is on the last Friday.", "Sprinkler system needs draining before frost."],
  ["access", "How do I get in the office on a Sunday?", "Office access at weekends: tell security the day before, use the side door on Mill Lane, and disarm with your badge.", "Office chair squeaks. Oil is in the drawer.", "Sunday roast at two. Bring gravy."],
  ["access", "How can I open the shared calendar for the club?", "Club calendar access: Yusuf adds you by email address, then it shows under other calendars after a restart.", "Club sandwich without bacon for Leila.", "Calendar with the mountain photos makes a nice present."],
  ["access", "How do I reach the test server?", "Test server access: connect the VPN first, then ssh to staging-2 as deploy. The key is in the vault.", "Driving test on the 17th at nine.", "Server at the cafe was called Remy. Tip him."],
];

/** Questions no note answers, though notes share their words: whatever takes the fifth place here is wrong. Split like the rows. */
const NO_ANSWER: readonly string[] = [
  "What time does the pharmacy close on Saturdays?",
  "What did the lawyer charge for writing the will?",
  "Who won the chess tournament at the library?",
  "How do I pair the headphones with the television?",
  "How do I change the chain on my bicycle?",
  "Which hospital was grandpa born in?",
  "What is the name of the new neighbour's cat?",
  "When do the swimming lessons start again?",
  "When does my passport expire?",
  "What was the score in the final on Sunday?",
  "How much did the violin cost?",
  "Why did Aunt Rosa move to Portugal?",
  "Which film did we watch on our first date?",
  "How do I prune the apple tree?",
  "Where did I park at the concert?",
  "What size tyres does the trailer need?",
];

export const WORDING_NOTES = ROWS.reduce((n, r) => n + r.length - 2, 0);

/** Both parts index the same notes, so one recording of the notes serves both; the fingerprints differ by their questions. */
export function wording(seed: number, part: "tune" | "holdout"): CorpusSpec {
  const rand = rng(seed + 11);
  const entries: CorpusEntry[] = [], queries: GoldenQuery[] = [];
  const mine = (i: number) => i % 2 === (part === "tune" ? 0 : 1);
  ROWS.forEach(([kind, question, gold, ...others], i) => {
    [gold, ...others].forEach((text, n) => entries.push(entry(`wd-${i}-${n}`, text, { ageDays: 1 + Math.floor(rand() * 500), importanceScore: 2 + Math.floor(rand() * 3) })));
    if (mine(i)) queries.push(query(`wd-q-${i}`, "wording", question, [`wd-${i}-0`], { tags: [`subset:${kind}`] }));
  });
  NO_ANSWER.forEach((question, i) => { if (mine(i)) queries.push(query(`wd-none-${i}`, "wording", question, [], { tags: ["subset:no-answer"] })); });
  return finish(part === "tune" ? "wording" : "wording-holdout", seed, entries, queries);
}
