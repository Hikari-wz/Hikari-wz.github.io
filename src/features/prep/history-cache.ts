interface Cursor {
  seq: number;
  itemIndex: number;
}
interface Page<Event> {
  upper: number;
  events: Event[];
  hasMore: boolean;
}
interface History<Event> {
  upper: number;
  events: Event[];
}

// Account-local memory only. An upper bound becomes reusable once every page
// through that bound has arrived, including pages with no events in this scope.
export function prepHistoryCache<Event extends Cursor>() {
  const scopes = new Map<string, Promise<History<Event>>>();
  return {
    clear: () => scopes.clear(),
    async read(key: string, upper: number, fetch: (cursor: Cursor) => Promise<Page<Event>>) {
      const previous = scopes.get(key);
      let cached: History<Event> | undefined;
      const next = (async () => {
        cached = await previous?.catch(() => undefined);
        if (cached && cached.upper >= upper) return cached;
        const events = cached ? [...cached.events] : [];
        let cursor = cached ? { seq: cached.upper, itemIndex: 2_147_483_647 } : { seq: 0, itemIndex: 0 };
        for (;;) {
          const page = await fetch(cursor);
          if (page.upper !== upper) throw new Error('历史分页上界异常。');
          for (const event of page.events) {
            if (event.seq > upper || event.seq < cursor.seq ||
                (event.seq === cursor.seq && event.itemIndex <= cursor.itemIndex)) throw new Error('历史分页游标异常。');
            events.push(event);
            cursor = event;
          }
          if (!page.hasMore) return { upper, events };
          if (!page.events.length) throw new Error('历史分页游标异常。');
        }
      })();
      scopes.delete(key);
      scopes.set(key, next);
      if (scopes.size > 4) scopes.delete(scopes.keys().next().value!);
      try {
        return (await next).events.filter(event => event.seq <= upper);
      } catch (error) {
        if (scopes.get(key) === next) {
          if (cached) scopes.set(key, Promise.resolve(cached));
          else scopes.delete(key);
        }
        throw error;
      }
    },
  };
}
