import assert from 'node:assert/strict';
import { foldCopies, stripSentNote, byOpens } from '../src/lib/send-copies';

const row = (id: string, to: string, sec: number, extra: object = {}) => ({ id, from_email: 'Z <z@x.com>', to_email: to, subject: 'Lease offer', created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString(), direction: 'sent', tracked: true, ...extra });
const ids = (r: Array<Array<{ id: string }>>) => r.map(g => g.map(x => x.id).join('+'));

assert.deepEqual(ids(foldCopies([row('a', 'a@y.com', 0), row('b', 'Bo <b@y.com>', 2), row('c', 'c@y.com', 4)])), ['a+b+c']);
assert.deepEqual(ids(foldCopies([row('b', 'b@y.com', 2), row('a', 'a@y.com', 0)])), ['a+b'], 'newest-first input');
assert.deepEqual(ids(foldCopies([row('a', 'a@y.com', 0), row('b', 'b@y.com', 200)])), ['a', 'b'], 'too far apart');
assert.deepEqual(ids(foldCopies([row('a', 'a@y.com', 0), row('b', 'a@y.com', 5)])), ['a', 'b'], 'same person twice');
assert.deepEqual(ids(foldCopies([row('a', 'a@y.com, b@y.com', 0), row('b', 'c@y.com', 1)])), ['a', 'b'], 'shared email is not a copy');
assert.deepEqual(ids(foldCopies([row('a', 'a@y.com', 0), row('b', 'b@y.com', 1, { direction: 'received' })])), ['a', 'b']);
assert.deepEqual(ids(foldCopies([row('a', 'a@y.com', 0), row('b', 'b@y.com', 1, { subject: 'Other' })])), ['a', 'b']);
console.log('send-copies: ok');

assert.equal(stripSentNote('Sent to a@y.com, b@y.com — reply to include everyone.\n\nHi both'), 'Hi both');
assert.equal(stripSentNote('Hi, I Sent to you'), 'Hi, I Sent to you');
assert.deepEqual(byOpens([row('a', 'a@y.com', 0), row('b', 'b@y.com', 1, { open_count: 3 }), row('c', 'c@y.com', 2, { opened_at: 'x' })]).map(r => r.id), ['b', 'c', 'a']);
console.log('send-copies helpers: ok');
