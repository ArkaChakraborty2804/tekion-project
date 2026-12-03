/**
 * Synthetic knowledge-base content for the demo: owner-manual excerpts, maintenance schedules, service bulletins and
 * dealer FAQs for the seeded models. All text is written for this prototype (not copied from OEM manuals, which are
 * copyrighted) and every document is labelled synthetic. Maintenance schedules are generated from knowledge.ts so
 * the chat and the reminders always quote the same intervals and prices.
 */
import type { Db } from './db.ts';
import { scheduleFor } from './knowledge.ts';
import { upsertDocument, type KbDocumentInput } from './kb.ts';

const SYN = '(Synthetic demo content, not an OEM document.)';

const MODELS: Array<{ make: string; model: string }> = [
  { make: 'Toyota', model: 'Camry' }, { make: 'Toyota', model: 'RAV4' }, { make: 'Toyota', model: 'Corolla' },
  { make: 'Honda', model: 'Civic' }, { make: 'Honda', model: 'CR-V' }, { make: 'Honda', model: 'Accord' },
  { make: 'Ford', model: 'Escape' }, { make: 'Tesla', model: 'Model 3' },
];

function scheduleDoc(make: string, model: string): KbDocumentInput {
  const { milestones } = scheduleFor(make, model);
  const body = milestones.map((m) =>
    `${m.title} (every ${m.mileage.toLocaleString('en-US')} miles or ${m.intervalMonths} months, whichever comes first): ${m.requiredServices.join(', ')}.`
    + `${m.parts.length ? ` Parts: ${m.parts.join(', ')}.` : ''} Estimated dealer price $${m.estCost}.`).join('\n\n');
  return { title: `${make} ${model} maintenance schedule`, sourceType: 'schedule', make, model, yearFrom: null, yearTo: null, body: `${body}\n\n${SYN}` };
}

const MANUALS: KbDocumentInput[] = [
  { title: 'Toyota owner manual: warning lights', sourceType: 'manual', make: 'Toyota', model: null, yearFrom: null, yearTo: null, body: `
A red brake system warning light means low brake fluid or a brake system fault. Stop in a safe place and contact your dealer before driving further.

An amber tire pressure (TPMS) light means one or more tires is at least 25 percent below the recommended pressure. Check pressures when the tires are cold.

A flashing check-engine light means the engine is misfiring. Reduce speed and have the vehicle inspected soon. A steady check-engine light should be checked at your next convenient visit.

The maintenance-required light turns on when an oil change is due based on distance driven since the last reset. ${SYN}` },
  { title: 'Toyota Camry owner manual (2018 and later): tires and brakes', sourceType: 'manual', make: 'Toyota', model: 'Camry', yearFrom: 2018, yearTo: null, body: `
Recommended cold tire pressure for the Camry is 35 psi front and rear. Check pressures monthly and before long trips.

A light squeal when braking at low speed can come from the brake pad wear indicator, a small metal tab that touches the rotor when the pads are nearly worn. Have the pads inspected when you hear it.

Rotate the tires at each 5,000-mile inspection to even out tread wear. ${SYN}` },
  { title: 'Toyota RAV4 owner manual: all-wheel drive', sourceType: 'manual', make: 'Toyota', model: 'RAV4', yearFrom: 2019, yearTo: null, body: `
The RAV4 all-wheel-drive system sends power to the rear wheels when the front wheels slip. Use four tires of the same brand, size and tread depth to protect the drivetrain.

Recommended cold tire pressure for the RAV4 is 35 psi front and rear. ${SYN}` },
  { title: 'Honda owner manual: Maintenance Minder', sourceType: 'manual', make: 'Honda', model: null, yearFrom: null, yearTo: null, body: `
Honda vehicles use the Maintenance Minder system. It shows the remaining engine oil life as a percentage and displays a service code when maintenance is due.

Code A means replace the engine oil. Code B means replace the engine oil and filter and inspect the brakes and other items. Sub-code 1 means rotate the tires; sub-code 2 means replace the engine air filter and cabin air filter.

When oil life reaches 15 percent, plan a service visit soon. At 0 percent the oil change is overdue. ${SYN}` },
  { title: 'Honda CR-V owner manual: tires and real-time AWD', sourceType: 'manual', make: 'Honda', model: 'CR-V', yearFrom: 2017, yearTo: null, body: `
Recommended cold tire pressure for the CR-V is 33 psi front and rear.

The real-time AWD system uses a rear differential with its own fluid. The rear differential fluid is replaced at the Maintenance Minder 30k Service. ${SYN}` },
  { title: 'Ford owner manual: Intelligent Oil-Life Monitor', sourceType: 'manual', make: 'Ford', model: null, yearFrom: null, yearTo: null, body: `
The Intelligent Oil-Life Monitor calculates when the oil needs changing from engine temperature, speed and running time. A message appears when oil life is low.

Change the oil when the monitor asks, or every 10,000 miles or 12 months, whichever comes first. ${SYN}` },
  { title: 'Ford Escape owner manual: tires', sourceType: 'manual', make: 'Ford', model: 'Escape', yearFrom: 2020, yearTo: null, body: `
Recommended cold tire pressure for the Escape is 35 psi front and rear. The tire label on the driver door frame shows the exact value for your vehicle. ${SYN}` },
  { title: 'Tesla Model 3 owner manual: maintenance and braking', sourceType: 'manual', make: 'Tesla', model: 'Model 3', yearFrom: null, yearTo: null, body: `
The Model 3 has no engine oil, spark plugs or fuel filters. Regular maintenance is tire rotation every 6,250 miles, cabin air filter replacement every 2 years, and a brake fluid health check every 4 years.

Regenerative braking slows the car when you lift off the accelerator, so the brake pads wear slowly. In winter regions, the brake calipers should be cleaned and lubricated every 12,500 miles.

Recommended cold tire pressure for the Model 3 is 42 psi front and rear. ${SYN}` },
];

const GENERAL: KbDocumentInput[] = [
  { title: 'Owner care guide: lights, battery and electrical', sourceType: 'manual', make: null, model: null, yearFrom: null, yearTo: null, body: `
Interior lights that flicker are most often caused by a loose bulb or connector, a worn door switch, or a weak battery. If the flicker comes with dim headlights, slow cranking or a battery warning light, have the battery and charging system tested soon.

A battery usually lasts 3 to 5 years. Slow starting on cold mornings is a common early sign that it needs testing.

Headlights or tail lights that stop working are usually a failed bulb or fuse. Driving at night with a failed headlight is unsafe; book a visit soon. ${SYN}` },
  { title: 'Owner care guide: tyres, noises and vibration', sourceType: 'manual', make: null, model: null, yearFrom: null, yearTo: null, body: `
A vibration in the steering wheel at highway speed is most often caused by wheels that are out of balance. A pull to one side usually means uneven tyre pressure or a wheel alignment issue.

Check tyre pressure monthly when the tyres are cold, using the value on the label inside the driver door frame.

A clunk over bumps can come from worn suspension parts and should be inspected. A rattle from under the car is often a loose heat shield. ${SYN}` },
];

const BULLETINS: KbDocumentInput[] = [
  { title: 'Service bulletin SB-CAM-21: front brake squeal at low speed', sourceType: 'bulletin', make: 'Toyota', model: 'Camry', yearFrom: 2018, yearTo: 2021, body: `
Some Camry vehicles may have a light squeal from the front brakes at low speed in cold, damp weather. Technicians install updated pad shims during a brake inspection. The update is covered while the vehicle is under its basic coverage. ${SYN}` },
  { title: 'Service bulletin SB-CRV-19: oil level rising in cold climates', sourceType: 'bulletin', make: 'Honda', model: 'CR-V', yearFrom: 2017, yearTo: 2019, body: `
In very cold climates some CR-V engines may show an oil level above the full mark after many short trips. Technicians apply a software update and change the oil. Ask your advisor if you notice a fuel smell from the oil. ${SYN}` },
];

const FAQS: KbDocumentInput[] = [
  { title: 'Dealer FAQ: hours and booking', sourceType: 'faq', make: null, model: null, yearFrom: null, yearTo: null, body: `
The service department is open Monday to Saturday from 8 AM to 5 PM. You can book, move or cancel an appointment any time in your Digital Garage.

Most routine visits such as an oil change and tire rotation take about 1 hour. Major milestone services take 2 to 3 hours. ${SYN}` },
  { title: 'Dealer FAQ: loaner cars and shuttle', sourceType: 'faq', make: null, model: null, yearFrom: null, yearTo: null, body: `
Loaner cars are available for visits expected to take longer than 2 hours. Ask for one when you book; availability is limited.

A complimentary shuttle runs within 10 miles of the dealership during service hours. ${SYN}` },
  { title: 'Dealer FAQ: recalls and payment', sourceType: 'faq', make: null, model: null, yearFrom: null, yearTo: null, body: `
Safety recall repairs are done at no charge to you, whether or not you bought the vehicle here. Bring the recall notice or your VIN.

We accept major credit cards and debit cards. Prices shown in your Digital Garage are estimates; your advisor confirms the final price before any work starts. ${SYN}` },
];

/** Loads the demo knowledge base for a tenant. Returns the number of documents written. */
export async function seedKnowledgeBase(db: Db, tenantId: string): Promise<number> {
  const docs = [...MODELS.map((m) => scheduleDoc(m.make, m.model)), ...MANUALS, ...GENERAL, ...BULLETINS, ...FAQS];
  for (const d of docs) await upsertDocument(db, tenantId, d, 'u-admin');
  return docs.length;
}
