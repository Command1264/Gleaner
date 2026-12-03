import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, Telegram } from '../src/api.mjs';
import { Store } from '../src/store.mjs';
import { Inbox } from '../src/inbox.mjs';
import { maintain } from '../src/runtime.mjs';
import { fixture, update } from './helpers.mjs';
const reply = f => f.store.db.prepare('SELECT * FROM replies ORDER BY rowid').get();

test('one aggregate reply targets incoming message, not update ID; dedup remains per source', async t => {
  const f=fixture(t); const first=update(500,'https://example.com/a https://example.com/b'); first.message.message_id=17;
  f.inbox.ingest(first); f.inbox.ingest(first); await f.inbox.flush(); assert.equal(f.sent.length,0);
  await f.inbox.work(); await f.inbox.flush(); assert.equal(f.sent.length,0);
  await f.inbox.work(); await f.inbox.flush(); await f.inbox.flush();
  assert.equal(f.sent.length,1); assert.equal(f.sent[0].replyToMessageId,17); assert.match(f.sent[0].text,/2\/2/);
  assert.equal(reply(f).telegram_id,f.sent[0].messageId);
  f.inbox.ingest(update(18,'https://example.com/a')); await f.inbox.work(); await f.inbox.flush();
  assert.equal(f.sent.length,2); assert.equal(f.notion.creates,2); assert.equal(f.notion.appends,1);
});
test('help, status, no URL and caption each produce one threaded response',async t=>{
  const f=fixture(t);
  for(const [id,text] of [[1,'/start'],[2,'/help'],[3,'/status'],[4,'No URL']]) f.inbox.ingest(update(id,text));
  const u=update(5); delete u.message.text; u.message.caption='https://example.com/caption'; f.inbox.ingest(u);
  await f.inbox.work(); await f.inbox.flush();
  assert.deepEqual(f.sent.map(r=>r.replyToMessageId),[1,2,3,4,5]);
});
test('grace period and partial progress are truthful, completion edits original', async t=>{
  const f=fixture(t); f.inbox.ingest(update(1,'https://example.com/a https://example.com/b'));
  await f.inbox.work(); f.advance(14); await f.inbox.flush(); assert.equal(f.sent.length,0);
  f.advance(1); await f.inbox.flush(); assert.equal(f.sent.length,1); assert.match(f.sent[0].text,/1\/2/);
  assert.match(f.sent[0].text,/同步中/); await f.inbox.work(); await f.inbox.flush();
  assert.equal(f.sent.length,1); assert.equal(f.edits.length,1); assert.match(f.edits[0].text,/2\/2/);
});
test('temporary failure edits fallback to success without another send',async t=>{
  const f=fixture(t); f.notion.failure='rate'; f.inbox.ingest(update(1)); await f.inbox.work(); await f.inbox.flush();
  assert.equal(f.sent.length,1); assert.match(f.sent[0].text,/稍後自動重試/);
  f.notion.failure=null; f.advance(31); await f.inbox.work(); await f.inbox.flush();
  assert.equal(f.sent.length,1); assert.equal(f.edits.length,1); assert.equal(f.edits[0].messageId,reply(f).telegram_id);
  assert.equal(reply(f).attempts,0);
});
test('blocked predecessor and terminal partial results never promise automatic retry',async t=>{
  const f=fixture(t); f.notion.find=async()=>{throw new ApiError('denied',403);};
  f.inbox.ingest(update(1)); await f.inbox.work(); f.inbox.ingest(update(2)); await f.inbox.flush();
  assert.equal(f.sent.length,2); assert.ok(f.sent.every(r=>r.text.includes('需人工檢查')));
  f.inbox.ingest(update(3,'https://example.com/three https://example.com/four'));
  f.store.db.prepare("UPDATE events SET state='done' WHERE id='42:3:1'").run();
  f.store.db.prepare("UPDATE events SET state='review' WHERE id='42:3:2'").run(); await f.inbox.flush();
  assert.match(f.sent[2].text,/1\/2/); assert.match(f.sent[2].text,/需人工檢查/);
});
test('preflight outage distinguishes actual temporary failure, blocked setup, and no attempt',async t=>{
  const f=fixture(t); f.inbox.ingest(update(1)); f.store.set('notion_preflight','temporary'); await f.inbox.flush();
  assert.match(f.sent[0].text,/暫時無法同步/); assert.equal(f.store.events()[0].attempts,0);
  f.store.set('notion_preflight','blocked'); await f.inbox.flush(); assert.match(f.edits[0].text,/需人工檢查/);
});
test('initial send network/408/5xx/invalid result is review and never blindly replayed',async t=>{
  for(const status of [0,408,500,'invalid']) {
    const f=fixture(t); f.inbox.ingest(update(1)); await f.inbox.work(); let calls=0;
    f.telegram.send=async()=>{calls++; if(status==='invalid') return undefined; throw new ApiError('remote_error',status);};
    await f.inbox.flush(); assert.equal(reply(f).state,'review'); f.advance(); maintain(f.store,['retry-replies']); await f.inbox.flush(); assert.equal(calls,1);
  }
});
test('429 pauses globally and budget cannot be reset by refresh or aggregate progress',async t=>{
  const f=fixture(t); f.inbox.ingest(update(1)); f.inbox.ingest(update(2)); f.advance(15);
  let calls=0; f.telegram.send=async()=>{calls++; throw new ApiError('rate',429,30);};
  await f.inbox.flush(); await f.inbox.flush(); assert.equal(calls,1);
  f.advance(29); await f.inbox.flush(); assert.equal(calls,1); f.advance(1); await f.inbox.flush(); assert.equal(calls,2);
  f.store.db.prepare("UPDATE replies SET attempts=11,next_at=0 WHERE message_id='42:1'").run(); f.advance(31);
  await f.inbox.flush(); assert.equal(reply(f).state,'blocked'); assert.equal(reply(f).attempts,12);
  await f.inbox.work(); f.inbox.refreshReplies(); assert.equal(reply(f).state,'blocked'); assert.equal(reply(f).attempts,12);
});
test('missing/deleted/denied edit never falls back to a new message, even manual retry',async t=>{
  for(const status of [400,403]) {
    const f=fixture(t); f.inbox.ingest(update(1)); f.advance(15); await f.inbox.flush(); const id=reply(f).telegram_id;
    let calls=0; f.telegram.edit=async(_chat,_text,mid)=>{calls++; assert.equal(mid,id); throw new ApiError('remote_error',status);};
    await f.inbox.work(); await f.inbox.flush(); await f.inbox.flush(); assert.equal(reply(f).state,'blocked');
    maintain(f.store,['retry-replies']); await f.inbox.flush(); assert.equal(calls,2); assert.equal(f.sent.length,1);
  }
});
test('invalid/cross-chat target is blocked, and stopped send does not consume retry budget',async t=>{
  const f=fixture(t); f.inbox.ingest(update(1,'No URL')); f.store.db.prepare('UPDATE replies SET chat_id=99').run();
  await f.inbox.flush(); assert.equal(f.sent.length,0); assert.equal(reply(f).state,'blocked');
  for(const r of [{message_id:'none',chat_id:42},{message_id:'42:1',chat_id:99}]) assert.equal(f.store.replyTarget(r),null);
  f.store.db.prepare("UPDATE replies SET chat_id=42,state='pending',attempts=0,next_at=0").run();
  f.telegram.send=async()=>{throw new ApiError('stopped_before_send');}; await f.inbox.flush();
  assert.equal(reply(f).state,'pending'); assert.equal(reply(f).attempts,0);
});
test('atomic v1 migration preserves rows and quarantines even pending0 unknown-delivery crash windows',async t=>{
  const f=fixture(t);
  for(let id=1;id<=4;id++) f.inbox.ingest(update(id,`https://example.com/${id}`));
  f.store.db.prepare("UPDATE events SET state='done' WHERE message_id='42:1'").run();
  f.store.db.exec(`DROP TABLE replies; PRAGMA user_version=1;
    INSERT INTO outbox(id,chat_id,text,state,attempts) VALUES
    ('ack:42:1',42,'old ack','done',0),('done:42:1:1',42,'old success','done',0),
    ('ack:42:2',42,'old ack','pending',0),('failure:42:2:1',42,'old fail','pending',0),
    ('ack:42:3',42,'old ack','done',0),('ack:42:4',42,'old ack','pending',1);`);
  const reopened=new Store(f.file);
  try {
    assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version,2);
    assert.deepEqual(reopened.db.prepare('SELECT state FROM replies ORDER BY message_id').all().map(r=>r.state),['suppressed','review','review','review']);
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM outbox').get().n,6);
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM outbox WHERE state='done'").get().n,3);
    assert.equal(reopened.events().length,4); assert.equal(reopened.db.prepare('SELECT count(*) n FROM messages').get().n,4);
    const inbox=new Inbox(reopened,f.telegram,f.notion,42,()=>1800000020); await inbox.flush(); assert.equal(f.sent.length,0);
    maintain(reopened,['retry-replies']);
    const again=new Store(f.file); again.close(); await inbox.flush(); assert.equal(f.sent.length,0);
  } finally {reopened.close();}
});
test('migration rollback keeps v1 intact on failure',t=>{
  const f=fixture(t); f.inbox.ingest(update(1));
  f.store.db.exec("DROP TABLE replies; PRAGMA user_version=1; CREATE TRIGGER reject_migration BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT,'test'); END; INSERT INTO outbox(id,chat_id,text) VALUES('ack:42:1',42,'old');");
  assert.throws(()=>new Store(f.file),/test/); assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='replies'").get().n,0);
  assert.equal(f.store.db.prepare('SELECT state FROM outbox').get().state,'pending');
});
test('more than twelve successful edits do not exhaust consecutive-failure budget',async t=>{
  const f=fixture(t); f.inbox.ingest(update(1,Array.from({length:14},(_,i)=>`https://example.com/${i}`).join(' ')));
  f.advance(16); await f.inbox.flush();
  for(let i=0;i<14;i++){await f.inbox.work(); await f.inbox.flush();}
  assert.equal(f.sent.length,1); assert.equal(f.edits.length,14); assert.equal(reply(f).state,'sent');
  assert.equal(reply(f).attempts,0); assert.match(reply(f).sent_text,/14\/14/);
});
test('/status surfaces notification review and blocked but excludes suppressed history',async t=>{
  const f=fixture(t);
  for(let id=1;id<=3;id++)f.inbox.ingest(update(id));
  f.store.db.exec("UPDATE replies SET state='review' WHERE message_id='42:1'; UPDATE replies SET state='blocked' WHERE message_id='42:2'; UPDATE replies SET state='suppressed' WHERE message_id='42:3';");
  f.inbox.ingest(update(4,'/status')); await f.inbox.flush(); assert.equal(f.sent.length,1);
  assert.match(f.sent[0].text,/通知待處理：2/); assert.ok(!f.sent[0].text.includes('42:'));
});
