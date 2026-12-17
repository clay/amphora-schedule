'use strict';

// The publish loop against a real HTTP server: what happens to a scheduled row for each kind of
// answer (or no answer) from the instance that publishes. Only the database is faked.

const http = require('http'),
  net = require('net'),
  { handlePublishInstances, publishExternally, post, unschedule, setLog } = require('./schedule'),
  db = require('./db'),
  bus = require('./bus'),
  logger = jest.fn(),
  requests = [],
  // the server-side close of each answer whose body never ends, by path
  closed = new Map(),
  AT = '2026-01-01T00:00:00.000Z',
  EDITOR = { username: 'editor' };

jest.mock('./db');
setLog(logger);
bus.setPublish(jest.fn());

// what an editor does while a publish is in flight (the server waits for it before answering)
let server, base, rows, metas, whilePublishing;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * @returns {Promise<number>} a port nothing listens on
 */
function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();

      s.close(() => resolve(port));
    });
  });
}

/**
 * Records a request, with whether its page was still marked as scheduled when it arrived.
 * @param {http.IncomingMessage} req
 */
function record(req) {
  const meta = metas.get(`${req.headers.host}${req.url.replace('@published', '')}`);

  requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, scheduled: meta && meta.scheduled });
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    record(req);
    await whilePublishing();

    switch (req.url.replace('@published', '')) {
      case '/_pages/ok': return json(res, 200, { published: true });
      case '/_pages/missing': return json(res, 404, { message: 'no such page', code: 404 });
      case '/_pages/html': res.writeHead(500, { 'Content-Type': 'text/html' }); return res.end('<html>error</html>');
      case '/_pages/empty': res.writeHead(200); return res.end();
      case '/_pages/slow': return setTimeout(() => json(res, 200, { slow: true }), 150);
      case '/_pages/truncated':
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
        res.write('{"a":');
        return setTimeout(() => res.socket.destroy(), 20);
      case '/_pages/unread':
        // an error answer whose body never ends: only the client can close its connection
        closed.set(req.url, new Promise((resolve) => res.on('close', resolve)));
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        return res.write('busy');
      default: return json(res, 404, {});
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  requests.length = 0;
  closed.clear();
  rows = new Map();
  metas = new Map();
  whilePublishing = () => {};
  db.db = {
    getMeta: jest.fn((uri) => Promise.resolve(metas.get(uri))),
    patchMeta: jest.fn((uri, patch) => {
      metas.set(uri, Object.assign({}, metas.get(uri), patch));
      return Promise.resolve();
    })
  };
  db.selectPublishableItems.mockImplementation(() => Promise.resolve({ rows: Array.from(rows.values()) }));
  db.selectItem.mockImplementation((id) => Promise.resolve({ rows: rows.has(id) ? [rows.get(id)] : [] }));
  db.deleteItem.mockImplementation((id) => {
    rows.delete(id);
    return Promise.resolve({});
  });
  db.insertItem.mockImplementation((id, data) => {
    rows.set(id, { id, data });
    return Promise.resolve({});
  });
});

/**
 * @param {Promise} promise
 * @param {number} ms
 * @returns {Promise} the promise, or a rejection if it is still pending after ms
 */
function within(promise, ms) {
  return Promise.race([promise, new Promise((resolve, reject) => setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms).unref())]);
}

/**
 * @param {string} page
 * @returns {string} the uri the page's metadata is read and patched at
 */
function uriOf(page) {
  return `${base.replace('http://', '')}${page}`;
}

/**
 * Marks a page as scheduled, like scheduling it from Kiln does.
 * @param {string} page
 */
function markScheduled(page) {
  metas.set(uriOf(page), { scheduled: true, scheduledTime: AT });
}

/**
 * @param {string} id
 * @param {string} page
 * @returns {Object} the scheduled row
 */
function schedule(id, page) {
  const row = { id, data: { at: 1, publish: `${base}${page}` } };

  rows.set(id, row);
  markScheduled(page);

  return row;
}

describe('services/schedule against an http server', () => {
  describe('publishExternally', () => {
    test('marks the page as not scheduled, then puts to the @published version of the url, with the access token and no body', async () => {
      markScheduled('/_pages/ok');

      const result = await publishExternally(`${base}/_pages/ok`);

      expect(result).toEqual({ published: true });
      expect(requests).toEqual([{ method: 'PUT', path: '/_pages/ok@published', authorization: `Token ${process.env.CLAY_ACCESS_KEY}`, scheduled: false }]);
      expect(metas.get(uriOf('/_pages/ok'))).toEqual({ scheduled: false, scheduledTime: null });
      expect(logger).not.toHaveBeenCalled();
    });

    test('rejects when the instance answers with an error status, and marks the page as scheduled again', async () => {
      markScheduled('/_pages/missing');

      await expect(publishExternally(`${base}/_pages/missing`)).rejects.toThrow('failed to publish url from schedule: [404] Not Found');

      expect(requests[0].scheduled).toBe(false);
      expect(metas.get(uriOf('/_pages/missing'))).toEqual({ scheduled: true, scheduledTime: AT });
    });

    test('rejects with the status, not the body, when an error page is not json', async () => {
      markScheduled('/_pages/html');

      await expect(publishExternally(`${base}/_pages/html`)).rejects.toThrow('failed to publish url from schedule: [500] Internal Server Error');
      expect(metas.get(uriOf('/_pages/html'))).toEqual({ scheduled: true, scheduledTime: AT });
    });

    test('rejects when a 2xx answer is empty, and leaves the page marked as not scheduled', async () => {
      markScheduled('/_pages/empty');

      await expect(publishExternally(`${base}/_pages/empty`)).rejects.toThrow(`invalid json response body at ${base}/_pages/empty@published reason: Unexpected end of JSON input`);
      expect(metas.get(uriOf('/_pages/empty'))).toEqual({ scheduled: false, scheduledTime: null });
      expect(logger).not.toHaveBeenCalled();
    });

    test('rejects when nothing answers, and marks the page as scheduled again', async () => {
      const port = await closedPort(),
        url = `http://127.0.0.1:${port}/_pages/ok`,
        uri = `127.0.0.1:${port}/_pages/ok`;

      metas.set(uri, { scheduled: true, scheduledTime: AT });

      await expect(publishExternally(url)).rejects.toThrow(`request to ${url}@published failed, reason: connect ECONNREFUSED 127.0.0.1:${port}`);
      expect(metas.get(uri)).toEqual({ scheduled: true, scheduledTime: AT });
    });

    test('closes the connection of an error answer instead of leaving its body unread', async () => {
      markScheduled('/_pages/unread');

      await expect(publishExternally(`${base}/_pages/unread`)).rejects.toThrow('failed to publish url from schedule: [503] Service Unavailable');
      await expect(within(closed.get('/_pages/unread@published'), 1000)).resolves.toBeUndefined();
    });

    test('rejects, instead of waiting for ever, when the connection drops in the middle of the answer', async () => {
      await expect(publishExternally(`${base}/_pages/truncated`)).rejects.toThrow(`request to ${base}/_pages/truncated@published failed, reason: other side closed`);
    });
  });

  describe('handlePublishInstances', () => {
    test('publishes a due row and deletes it', async () => {
      const row = schedule('site/_schedule/a', '/_pages/ok');

      await expect(handlePublishInstances()).resolves.toEqual([row.data]);

      expect(requests).toHaveLength(1);
      expect(rows.size).toBe(0);
      expect(metas.get(uriOf('/_pages/ok'))).toEqual({ scheduled: false, scheduledTime: null });
    });

    test('keeps the row of a page the instance refused, marks the page as scheduled again, and logs it once', async () => {
      schedule('site/_schedule/a', '/_pages/missing');

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(rows.has('site/_schedule/a')).toBe(true);
      expect(metas.get(uriOf('/_pages/missing'))).toEqual({ scheduled: true, scheduledTime: AT });
      expect(logger).toHaveBeenCalledTimes(1);
      expect(logger.mock.calls[0][1]).toBe('failed to publish url from schedule: [404] Not Found');
      expect(logger.mock.calls[0][2]).toMatchObject({ id: 'site/_schedule/a', publish: `${base}/_pages/missing` });
    });

    test.each([
      ['a non-json error page', '/_pages/html'],
      ['an empty answer', '/_pages/empty'],
      ['a connection that drops mid-answer', '/_pages/truncated']
    ])('keeps the row for the next interval after %s, and resolves with nothing', async (name, page) => {
      schedule('site/_schedule/a', page);

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(rows.has('site/_schedule/a')).toBe(true);
      expect(db.deleteItem).not.toHaveBeenCalled();
    });

    test('leaves a page unscheduled when an editor unschedules it while its publish fails', async () => {
      schedule('site/_schedule/a', '/_pages/missing');
      metas.get(uriOf('/_pages/missing')).history = [];
      whilePublishing = () => unschedule('site/_schedule/a', EDITOR);

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(rows.size).toBe(0);
      expect(metas.get(uriOf('/_pages/missing'))).toMatchObject({ scheduled: false, scheduledTime: null });
    });

    test('keeps the new time when an editor reschedules a page while its publish fails', async () => {
      const publish = `${base}/_pages/missing`,
        later = Date.parse('2027-01-01T00:00:00.000Z');

      metas.set(uriOf('/_pages/missing'), { history: [] });
      await post(`${uriOf('')}/_schedule`, { at: 1, publish }, EDITOR);
      whilePublishing = () => post(`${uriOf('')}/_schedule`, { at: later, publish }, EDITOR);

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(Array.from(rows.values()).map((row) => row.data)).toEqual([{ at: later, publish }]);
      expect(metas.get(uriOf('/_pages/missing'))).toMatchObject({ scheduled: true, scheduledTime: '2027-01-01T00:00:00.000Z' });
    });

    test('publishes every due row, and one that fails does not stop the others', async () => {
      schedule('site/_schedule/a', '/_pages/ok');
      schedule('site/_schedule/b', '/_pages/html');
      schedule('site/_schedule/c', '/_pages/ok');

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(requests).toHaveLength(3);
      expect(Array.from(rows.keys())).toEqual(['site/_schedule/b']);
    });

    test('logs every failure, with the schedule item it belongs to, and the error', async () => {
      schedule('site/_schedule/a', '/_pages/ok');
      schedule('site/_schedule/b', '/_pages/html');
      schedule('site/_schedule/c', '/_pages/truncated');
      schedule('site/_schedule/d', '/_pages/empty');

      await handlePublishInstances();

      const failures = logger.mock.calls.filter((call) => call[2] && call[2].id);

      expect(failures.map((call) => call[2].id).sort()).toEqual(['site/_schedule/b', 'site/_schedule/c', 'site/_schedule/d']);
      expect(failures.map((call) => call[2].publish).sort()).toEqual([`${base}/_pages/empty`, `${base}/_pages/html`, `${base}/_pages/truncated`]);
      failures.forEach(([level, message, data]) => {
        expect(level).toBe('error');
        expect(message).toBe(data.error.message);
        expect(data.stack).toBe(data.error.stack);
        expect(data.error).toBeInstanceOf(Error);
      });
    });

    test('a row without a publish url fails on its own, the other rows are still published', async () => {
      schedule('site/_schedule/a', '/_pages/ok');
      rows.set('site/_schedule/b', { id: 'site/_schedule/b', data: { at: 1 } });
      rows.set('site/_schedule/c', { id: 'site/_schedule/c' });

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(requests).toHaveLength(1);
      expect(Array.from(rows.keys())).toEqual(['site/_schedule/b', 'site/_schedule/c']);
      expect(logger.mock.calls.filter((call) => call[2] && call[2].id).map((call) => call[2].id).sort()).toEqual(['site/_schedule/b', 'site/_schedule/c']);
    });

    test('logs the failure and resolves with nothing when the database cannot be queried', async () => {
      const error = new Error('db is down');

      db.selectPublishableItems.mockImplementation(() => Promise.reject(error));

      await expect(handlePublishInstances()).resolves.toBeUndefined();

      expect(logger).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith('error', 'db is down', { stack: error.stack, error });
    });

    test('leaves a row alone while an earlier interval is still publishing it', async () => {
      const row = schedule('site/_schedule/a', '/_pages/slow'),
        first = handlePublishInstances(),
        second = await handlePublishInstances();

      expect(second).toEqual([]);
      await expect(first).resolves.toEqual([row.data]);
      expect(requests).toHaveLength(1);
      expect(rows.size).toBe(0);
    });

    test('publishes the other rows of a later interval while one is still being published', async () => {
      schedule('site/_schedule/a', '/_pages/slow');

      const first = handlePublishInstances();

      schedule('site/_schedule/b', '/_pages/ok');

      await expect(handlePublishInstances()).resolves.toEqual([{ at: 1, publish: `${base}/_pages/ok` }]);
      await first;

      expect(requests.map((r) => r.path).sort()).toEqual(['/_pages/ok@published', '/_pages/slow@published']);
      expect(rows.size).toBe(0);
    });

    test('tries a row again at the next interval after its publish failed', async () => {
      schedule('site/_schedule/a', '/_pages/html');

      await handlePublishInstances();
      await handlePublishInstances();

      expect(requests).toHaveLength(2);
      expect(rows.has('site/_schedule/a')).toBe(true);
    });

    test('has nothing to publish, nothing to log', async () => {
      await expect(handlePublishInstances()).resolves.toEqual([]);

      expect(logger).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
    });
  });
});
