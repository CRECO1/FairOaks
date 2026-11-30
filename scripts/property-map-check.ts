// Offline checks for the property map's address matching. Run: node_modules/.bin/tsx scripts/property-map-check.ts
import assert from 'node:assert/strict';
import { pickPoint } from '../src/lib/property-map/locate';
import { parseStreet, sameStreet, suiteOfAddress, toBuildings, naicsLabel, sameBusiness, groupByCompany } from '../src/lib/property-map/buildings';

let n = 0;
const ok = (v: unknown, msg: string) => { assert.ok(v, msg); n++; };
const same = (a: string, b: string) => ok(sameStreet(parseStreet(a), parseStreet(b)), `${a} == ${b}`);
const diff = (a: string, b: string) => ok(!sameStreet(parseStreet(a), parseStreet(b)), `${a} != ${b}`);

same('1369 South Main Street, Suite 104', '1369 S MAIN ST STE 106');
same('1369 S Main', '1369 S MAIN ST');
same('31007 I-10 W', '31007 IH 10 W STE 3');
same('28765 Interstate 10', '28765 IH10 W');
same('531 FM 3351', '531 FARM TO MARKET 3351');
same('1046 E Blanco Rd #200', '1046 E BLANCO RD');
same('100 North St', '100 NORTH ST');
diff('1369 S Main St', '1369 N MAIN ST');
diff('1369 S Main St', '1370 S MAIN ST');
diff('1369 S Main St', '1369 S SAUNDERS ST');
ok(parseStreet('IH-35 Pad Site') === null, 'no house number, no match');
ok(parseStreet('') === null, 'empty');
ok(suiteOfAddress('1369 S MAIN ST STE 104') === '104', 'suite');
ok(suiteOfAddress('9 MAIN ST #B') === 'B', 'hash suite');
ok(suiteOfAddress('1369 S MAIN ST') === '', 'no suite');
const b = toBuildings([
  { id: 'a', address: '10 Oak St', zip: '78006', latitude: 29.1, longitude: -98.1 },
  { id: 'b', address: '10 Oak Street Suite 2', zip: '78006', latitude: 29.1, longitude: -98.1 },
  { id: 'c', address: '12 Oak St', zip: '78006', latitude: 29.1, longitude: -98.1 },
  { id: 'd', address: '12 Oak St', zip: '78006' },
]);
ok(b.length === 2, 'two buildings');
ok(b[0].records.length === 2, 'suites grouped');
ok(naicsLabel('722511') === 'Food and drink' && naicsLabel('621492') === 'Medical' && naicsLabel('') === '', 'naics');

const at = (name: string, suite = '') => ({ name, suite });
ok(sameBusiness(at('Buildingstars Commercial Cleaning Solutions', '100'), at('BUILDINGSTARS OPERATIONS, INC.', '100')), 'same first word, same suite');
ok(sameBusiness(at('Acme Roofing LLC'), at('ACME ROOFING, INC.')), 'same name');
ok(!sameBusiness(at('Buildingstars Cleaning', '100'), at('BUILDINGSTARS OPERATIONS', '200')), 'other suite');
ok(!sameBusiness(at('Texas Oncology', '5'), at('TEXAS CRITTER EVICTORS', '5')), 'generic first word');
ok(!sameBusiness(at('Regus Management', '100'), at('GATORDUMPSTERS', '100')), 'same suite, different business');

same('151 NE Interstate 410 Loop', '151 NE LOOP 410');
same('40 NE Loop 410', '40 NE IH 410');
diff('100 NE Loop 410', '100 NW LOOP 410');
const near = { lat: 29.52, lng: -98.49 };
const p1 = pickPoint([{ lat: 29.519, lng: -98.4906 }, { lat: 29.5191, lng: -98.4906 }, { lat: 29.54, lng: -98.5 }], near);
ok(p1 && Math.abs(p1.lat - 29.51905) < 1e-6, 'nearest group wins');
ok(pickPoint([{ lat: 29.9, lng: -98.49 }], near) === null, 'too far from the current pin');
ok(pickPoint([{ lat: 29.5, lng: -98.4 }, { lat: 29.6, lng: -98.4 }], null) === null, 'two places, no pin: ambiguous');
ok(pickPoint([], near) === null, 'no points');

same('18756 Stone Oak Pky', '18756 STONE OAK PKWY');

const who = (id: string, name: string, suite = '') => ({ id, name, suite, person: id, type: 'Agent', phone: '' });
const g = groupByCompany([who('1', 'Stream Realty Partners', '102'), who('2', 'Stream Realty Partners LLC', '102'), who('3', 'Stream Realty Partners'), who('4', 'Partners Real Estate', '510')]);
ok(g.length === 2 && g[0].people.length === 3 && g[0].suite === '102', 'one company, one row');
const two = groupByCompany([who('1', 'Acme', '1'), who('2', 'Acme', '2'), who('3', 'Acme')]);
ok(two.length === 3, 'different suites stay apart');

const tail = groupByCompany([
  { ...who('1', 'Stream Realty Partners', '102') },
  { ...who('2', 'Stream Realty Partners - Michael T. Kent, SIOR'), person: 'Michael T. Kent' },
  { ...who('3', 'Smith - Jones Roofing'), person: 'Ana Lee' },
]);
ok(tail.length === 2 && tail[0].people.length === 2, 'name after a dash is dropped only when it is the person');

console.log(`property-map checks: ${n} passed`);
