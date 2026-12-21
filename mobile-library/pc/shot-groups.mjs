// Pure grouping for both desktop and the paired phone. Never move files.
export const shotViews = { latest: '최신순', episode: '방송 날짜별', channel: '방송인별' };
const kst = stamp => new Date(stamp + 32400000).toISOString().slice(0, 16).replace('T', ' ');
export function shotGroups(photos, mode, names = {}) {
  if (mode !== 'channel' && mode !== 'episode') return [];
  const groups = new Map();
  for (const photo of photos) {
    const ref = photo.channelId || photo.reference?.externalId || '';
    // YouTube's official receiver uses a video ID as its externalId.
    // It separates broadcasts, but is never the identity of the broadcaster.
    const video = (photo.provider || photo.reference?.provider) === 'youtube' && /^[\w-]{11}$/.test(ref);
    const id = video ? '' : ref;
    const who = (Object.hasOwn(names, id) && names[id]) || photo.channelName || '방송인 미상';
    const stamp = Number(photo.createdAt) || 0;
    const day = kst(stamp).slice(0, 10);
    const key = JSON.stringify([id || who, mode === 'channel' ? null : (photo.broadcastKey || (video ? ref : 'day:' + day))]);
    let group = groups.get(key);
    if (!group) {
      group = {key, who, first: stamp, last: stamp, items: [], title: '', detail: ''};
      groups.set(key, group);
    }
    group.first = Math.min(group.first, stamp);
    group.last = Math.max(group.last, stamp);
    group.items.push(photo);
  }
  const result = [...groups.values()];
  const episodes = new Map();
  for (const g of result) {
    const date = kst(g.first);
    g.title = mode === 'channel' ? g.who : date.slice(0,10) + ' · ' + g.who;
    if (mode === 'episode') {
      if (!episodes.has(g.title)) episodes.set(g.title, []);
      episodes.get(g.title).push(g);
    }
    g.detail = (mode === 'channel' ? kst(g.last).slice(0,10) : date.slice(11)) + ' · ' + g.items.length + '장';
  }
  // A label must remain distinguishable even for two broadcasts in the same minute.
  for (const peers of episodes.values()) {
    if (peers.length < 2) continue;
    peers.sort((a,b) => a.first - b.first || a.key.localeCompare(b.key));
    peers.forEach((group,index) => { group.detail = (index + 1) + '회차 · ' + group.detail; });
  }
  return result.sort((a,b) => mode === 'channel'
    ? a.who.localeCompare(b.who, 'ko', { numeric:true }) || b.last-a.last
    : b.last-a.last || a.who.localeCompare(b.who,'ko'));
}
