'use strict';

const {
    createScheduleObjectKey,
    setScheduleInterval,
    getIntervalDelay,
    publishExternally,
    del,
    post,
    getScheduleItem,
    getPrefix,
    setCustomInterval,
    getInterval,
    stopListening,
    startListening,
    handlePublishInstances,
    getScheduleList,
    setLog,
    unschedule
  } = require('./schedule'),
  rest = require('./rest'),
  db = require('./db'),
  bus = require('./bus'),
  logger = jest.fn(),
  // a due row whose publish fails, in the handlePublishInstances tests
  failedRow = { id: 'schedule id', data: { publish: 'some uri', at: 1000 } };

jest.mock('./rest');
jest.mock('./db');
setLog(logger);
// the real readJson, which reads the json of the response
rest.readJson.mockImplementation((res) => res.json());
bus.publish = jest.fn( () => Promise.resolve({}) );

/**
 * Makes the publish of a due row fail with a 500, for a page marked as scheduled.
 * @param {Object} row
 */
function failPublishOf(row) {
  rest.putObject.mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });
  db.selectPublishableItems.mockResolvedValue({ rows: [row] });
  db.db = {
    getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
    patchMeta: jest.fn(() => Promise.resolve())
  };
}

describe('services/schedule', () => {
  describe('createScheduleObjectKey', () => {
    test('creates an schedule object', () => {
      const uri = 'http://somehost.com/_pages/sometext',
        data = {
          at: 1000,
          publish: 'http://sometext.com/_components/instance'
        },
        scheduleKey = 'http://somehost.com/_schedule/c29tZXRleHQuY29tL19jb21wb25lbnRzL2luc3RhbmNl';

      expect(createScheduleObjectKey(uri, data)).toBe(scheduleKey);
    });

    test('throws an exception if the data is missing the at attribute', () => {
      const uri = 'http://somehost.com/_pages/sometext',
        data = {
          publish: 'http://sometext.com/_components/instance'
        };

      expect(createScheduleObjectKey.bind(null, uri, data)).toThrow('Client: Missing "at" property as number.');
    });

    test.each([
      ['a string', '1000'],
      ['null', null],
      ['a boolean', true],
      ['an object', { valueOf: () => 1 }],
      ['an array', [1000]]
    ])('throws an exception if the at attribute is %s', (name, at) => {
      const data = { at, publish: 'http://sometext.com/_components/instance' };

      expect(createScheduleObjectKey.bind(null, 'http://somehost.com/_pages/sometext', data)).toThrow('Client: Missing "at" property as number.');
    });

    test.each([0, -1, 1.5, 1e999, NaN])('accepts %p as the at attribute: any number is one', (at) => {
      const data = { at, publish: 'http://sometext.com/_components/instance' };

      expect(createScheduleObjectKey('http://somehost.com/_pages/sometext', data)).toBe('http://somehost.com/_schedule/c29tZXRleHQuY29tL19jb21wb25lbnRzL2luc3RhbmNl');
    });

    test('throws an exception if the data is missing the publish attribute', () => {
      const uri = 'http://somehost.com/_pages/sometext',
        data = {
          at: 1000,
        };

      expect(createScheduleObjectKey.bind(null, uri, data)).toThrow('Client: Missing "publish" property as valid url.');
    });

    test('throws an exception if the data is missing the publish attribute is not valid', () => {
      const uri = 'http://somehost.com/_pages/sometext',
        data = {
          at: 1000,
          publish: 'sometestingtext'
        };

      expect(createScheduleObjectKey.bind(null, uri, data)).toThrow('Client: Missing "publish" property as valid url.');
    });
  });

  describe('setScheduleInterval', () => {
    test('sets the interval delay to be used', () => {
      const interval = 100;

      setScheduleInterval(interval);

      expect(interval).toBe(getIntervalDelay());
    });
  });

  describe('publishExternally', () => {
    test('publishes an instance, replacing any version for the published version', () => {
      const uri = '/_component/some/instances/someinstance',
        publishedUri = '/_component/some/instances/someinstance@published';

      rest.putObject.mockResolvedValue(Promise.resolve({ ok: true, json: jest.fn() }));
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn( () => Promise.resolve())
      };

      return publishExternally(uri).then(() => {
        expect(rest.putObject.mock.calls.length).toBe(1);
        expect(rest.putObject.mock.calls[0][0]).toBe(publishedUri);
        expect(db.db.patchMeta.mock.calls.length).toBe(1);
        expect(db.db.patchMeta.mock.calls[0][0]).toBe(uri);
        expect(db.db.patchMeta.mock.calls[0][1]).toEqual({ scheduled: false, scheduledTime: null });
      });
    });

    test('clears the scheduled flags before it publishes, so the publish never announces published and scheduled together', async () => {
      rest.putObject.mockResolvedValue(Promise.resolve({ ok: true, json: jest.fn() }));
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn( () => Promise.resolve())
      };

      await publishExternally('/_pages/a');

      expect(db.db.patchMeta.mock.invocationCallOrder[0]).toBeLessThan(rest.putObject.mock.invocationCallOrder[0]);
    });

    test('puts the schedule back and rejects when the instance answers with an error status', async () => {
      const uri = '/_pages/a',
        scheduledTime = '2026-01-01T00:00:00.000Z';

      rest.putObject.mockResolvedValue(Promise.resolve({ ok: false, status: 500, statusText: 'Internal Server Error', json: jest.fn() }));
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime })),
        patchMeta: jest.fn( () => Promise.resolve())
      };

      await expect(publishExternally(uri)).rejects.toThrow('failed to publish url from schedule: [500] Internal Server Error');
      expect(db.db.patchMeta.mock.calls).toEqual([
        [uri, { scheduled: false, scheduledTime: null }],
        [uri, { scheduled: true, scheduledTime }]
      ]);
      expect(rest.readJson).not.toHaveBeenCalled();
    });

    test('puts the schedule back and rejects with the request error when nothing answers', async () => {
      const uri = '/_pages/a',
        error = new Error('request to /_pages/a@published failed, reason: connect ECONNREFUSED');

      rest.putObject.mockImplementation(() => Promise.reject(error));
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn( () => Promise.resolve())
      };

      await expect(publishExternally(uri)).rejects.toBe(error);
      expect(db.db.patchMeta.mock.calls[1]).toEqual([uri, { scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' }]);
    });

    test('logs a failure to put the schedule back, and still rejects with the publish error', async () => {
      const restoreError = new Error('db is down');

      rest.putObject.mockResolvedValue(Promise.resolve({ ok: false, status: 503, statusText: 'Service Unavailable', json: jest.fn() }));
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn()
          .mockImplementationOnce(() => Promise.resolve())
          .mockImplementationOnce(() => Promise.reject(restoreError))
      };

      await expect(publishExternally('/_pages/a')).rejects.toThrow('failed to publish url from schedule: [503] Service Unavailable');
      expect(logger).toHaveBeenCalledWith('error', 'db is down', { stack: restoreError.stack, error: restoreError, uri: '/_pages/a' });
    });

    test('does not publish when the page cannot be marked as not scheduled', async () => {
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn(() => Promise.reject(new Error('db is down')))
      };

      await expect(publishExternally('/_pages/a')).rejects.toThrow('db is down');
      expect(rest.putObject).not.toHaveBeenCalled();
    });

    test('publishes a page that has no metadata yet', async () => {
      rest.putObject.mockResolvedValue(Promise.resolve({ ok: true, json: jest.fn() }));
      db.db = {
        getMeta: jest.fn(() => Promise.resolve(null)),
        patchMeta: jest.fn( () => Promise.resolve())
      };

      await publishExternally('/_pages/a');

      expect(db.db.patchMeta.mock.calls).toEqual([['/_pages/a', { scheduled: false, scheduledTime: null }]]);
    });

    test('rejects, it does not throw, when it is given something that is not a url', async () => {
      const outcome = publishExternally(undefined);

      expect(outcome).toBeInstanceOf(Promise);
      await expect(outcome).rejects.toThrow();
      expect(rest.putObject).not.toHaveBeenCalled();
    });

    test('cancels the body of an error answer, so its connection is not kept open', async () => {
      const body = { cancel: jest.fn(() => Promise.resolve()) };

      rest.putObject.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable', body });
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn(() => Promise.resolve())
      };

      await expect(publishExternally('/_pages/a')).rejects.toThrow('failed to publish url from schedule: [503] Service Unavailable');
      expect(body.cancel).toHaveBeenCalledTimes(1);
    });

    test('still rejects with the status when the body of an error answer cannot be cancelled', async () => {
      rest.putObject.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable', body: { cancel: () => Promise.reject(new Error('already closed')) } });
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn(() => Promise.resolve())
      };

      await expect(publishExternally('/_pages/a')).rejects.toThrow('failed to publish url from schedule: [503] Service Unavailable');
      expect(logger).not.toHaveBeenCalled();
    });

    test('leaves the schedule alone when it changed while the publish ran', async () => {
      rest.putObject.mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn(() => Promise.resolve())
      };

      await expect(publishExternally('/_pages/a', () => Promise.resolve(false))).rejects.toThrow('failed to publish url from schedule: [500] Internal Server Error');
      expect(db.db.patchMeta.mock.calls).toEqual([['/_pages/a', { scheduled: false, scheduledTime: null }]]);
    });

    test('logs a failure to check the schedule, leaves the flags alone, and still rejects with the publish error', async () => {
      const checkError = new Error('db is down');

      rest.putObject.mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });
      db.db = {
        getMeta: jest.fn(() => Promise.resolve({ scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' })),
        patchMeta: jest.fn(() => Promise.resolve())
      };

      await expect(publishExternally('/_pages/a', () => Promise.reject(checkError))).rejects.toThrow('failed to publish url from schedule: [500] Internal Server Error');
      expect(db.db.patchMeta).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith('error', 'db is down', { stack: checkError.stack, error: checkError, uri: '/_pages/a' });
    });
  });

  describe('del', () => {
    test('deletes an instance of a schedule component', () => {
      const uri = '/_components/some/instances/someinstance',
        mockSelect = {
          rows: [
            {
              data: {
                at: 10000,
                publish: 'some/uri'
              }
            }
          ]
        };

      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));
      db.deleteItem.mockResolvedValue(Promise.resolve({}));

      return del(uri).then((data) => {
        expect(data).toEqual(mockSelect.rows[0].data);
        expect(db.selectItem.mock.calls.length).toBe(1);
        expect(db.selectItem.mock.calls[0][0]).toBe(uri);
        expect(db.deleteItem.mock.calls.length).toBe(1);
        expect(db.deleteItem.mock.calls[0][0]).toBe(uri);
      });
    });

    test('does not delete an instance of a schedule component if publish prop is missing', () => {
      const uri = '/_components/some/instances/someinstance',
        mockSelect = {
          rows: [
            {
              data: {
                at: 10000,
              }
            }
          ]
        };

      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));
      db.deleteItem.mockResolvedValue(Promise.resolve({}));

      return del(uri).then((data) => {
        expect(data).toEqual(mockSelect.rows[0].data);
        expect(db.selectItem.mock.calls.length).toBe(1);
        expect(db.selectItem.mock.calls[0][0]).toBe(uri);
        expect(db.deleteItem.mock.calls.length).toBe(0);
      });
    });

    test('does not delete an instance of a schedule item if it does not exists', () => {
      const uri = '/_components/some/instances/someinstance',
        mockSelect = {
          rows: []
        };

      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));

      return del(uri).then((data) => {
        expect(data).toEqual({});
        expect(db.selectItem.mock.calls.length).toBe(1);
        expect(db.selectItem.mock.calls[0][0]).toBe(uri);
        expect(db.deleteItem.mock.calls.length).toBe(0);
      });
    });
  });

  describe('unschedule', () => {
    test('deletes an instance of a schedule component', () => {
      const uri = '/_components/some/instances/instance',
        user = {},
        scheduleData = { at: 1000, publish: 'https://page.com/page' },
        mockSelect = {
          rows: [
            {
              data: scheduleData
            }
          ]
        };

      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));
      db.deleteItem.mockResolvedValue(Promise.resolve({}));

      return unschedule(uri, user).then(() => {
        expect(db.deleteItem.mock.calls.length).toBe(1);
      });
    });

    test('updates the metadata of the item whose publishing is to be unscheduled', () => {
      const uri = '/_components/some/instances/instance',
        user = {},
        scheduleData = { at: 1000, publish: 'https://some.com/url' },
        mockSelect = {
          rows: [
            {
              data: scheduleData
            }
          ]
        };

      db.db = { getMeta: jest.fn(), patchMeta: jest.fn() };
      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));
      db.deleteItem.mockResolvedValue(Promise.resolve({}));
      db.db.getMeta.mockResolvedValue(Promise.resolve({ url: 'https://some.com/url', history: [{action: 'create'}, { action: 'schedule' }] }));

      return unschedule(uri, user).then(() => {
        expect(db.db.getMeta.mock.calls.length).toBe(1);
        expect(db.db.getMeta.mock.calls[0][0]).toBe('some.com/url');
        expect(db.db.patchMeta.mock.calls.length).toBe(1);
        expect(db.db.patchMeta.mock.calls[0][1].scheduled).toBe(false);
        expect(bus.publish.mock.calls.length).toBe(1);
      });
    });
  });

  describe('post', () => {
    test('creates a schedule item to publish something in the future', () => {
      const uri = '/_components/someinstance',
        data = {
          at: 12345677,
          publish: 'http://some.com/_components/someinstance'
        },
        newRef = createScheduleObjectKey(uri, data);

      db.insertItem.mockResolvedValue(Promise.resolve({}));

      return post(uri, data, {}).then(() => {
        expect(db.insertItem.mock.calls.length).toBe(1);
        expect(bus.publish.mock.calls.length).toBe(1);
        expect(db.insertItem.mock.calls[0][0]).toBe(newRef);
        expect(db.insertItem.mock.calls[0][1]).toBe(data);
      });
    });

    test('updates metadata of the scheduled page', () => {
      const uri = '/_components/someinstance',
        data = {
          at: 12345677,
          publish: 'http://some.com/_components/someinstance'
        },
        newRef = createScheduleObjectKey(uri, data);

      db.db = { getMeta: jest.fn(), patchMeta: jest.fn() };
      db.insertItem.mockResolvedValue(Promise.resolve({}));
      db.db.getMeta.mockResolvedValue(Promise.resolve({ url: 'https://some.com/url', history: [{action: 'create'}] }));

      return post(uri, data, {}).then(() => {
        expect(db.insertItem.mock.calls.length).toBe(1);
        expect(db.insertItem.mock.calls[0][0]).toBe(newRef);
        expect(db.insertItem.mock.calls[0][1]).toBe(data);
        expect(db.db.getMeta.mock.calls.length).toBe(1);
        expect(db.db.getMeta.mock.calls[0][0]).toBe('some.com/_components/someinstance');
        expect(db.db.patchMeta.mock.calls.length).toBe(1);
        expect(db.db.patchMeta.mock.calls[0][1].scheduled).toBe(true);
      });
    });
  });

  describe('getScheduleItem', () => {
    test('gets a schedule item by its id', () => {
      const uri = 'http://some.com/_schedule/someinstance',
        mockSelect = {
          rows: [
            {
              data: {
                at: 10000,
                publish: 'http://some.com/_page/someinstance,'
              }
            }
          ]
        };

      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));

      return getScheduleItem(uri).then(() => {
        expect(db.selectItem.mock.calls.length).toBe(1);
        expect(db.selectItem.mock.calls[0][0]).toBe(uri);
      });
    });

    test('gets no schedule item if it does not exists', () => {
      const uri = 'http://some.com/_schedule/someinstance',
        mockSelect = {
          rows: []
        };

      db.selectItem.mockResolvedValue(Promise.resolve(mockSelect));

      return getScheduleItem(uri).then((data) => {
        expect(data).toEqual({});
        expect(db.selectItem.mock.calls.length).toBe(1);
        expect(db.selectItem.mock.calls[0][0]).toBe(uri);
      });
    });
  });

  describe('getScheduleList', () => {
    test('gets a schedule item list for a site', () => {
      const uri = 'http://some.com/_schedule/someinstance',
        prefix = getPrefix(uri);

      db.selectItemsFromSite.mockResolvedValue(Promise.resolve({}));

      return getScheduleList(uri).then(() => {
        expect(db.selectItemsFromSite.mock.calls.length).toBe(1);
        expect(db.selectItemsFromSite.mock.calls[0][0]).toBe(prefix);
      });
    });
  });

  describe('stopListening', () => {
    test('stops checking in intervals for publishable instances if the interval is set', () => {
      const mockInterval = 'some interval';

      setCustomInterval(mockInterval);

      expect(getInterval()).toBe(mockInterval);

      stopListening();

      expect(getInterval()).toBeNull();
    });

    test('do nothing when no interval is set', () => {
      setCustomInterval(null);

      expect(getInterval()).toBeFalsy();

      stopListening();

      expect(getInterval()).toBeFalsy();
    });
  });

  describe('startListening', () => {
    afterEach(() => {
      stopListening();
      jest.useRealTimers();
    });

    test('starts listening in intervals for publishable instances setting an interval', () => {
      setCustomInterval(null);
      jest.useFakeTimers();
      db.selectPublishableItems.mockResolvedValue({ rows: [] });

      expect(getInterval()).toBeNull();

      startListening();

      expect(getInterval()).toBeTruthy();
      expect(db.selectPublishableItems).not.toHaveBeenCalled();

      jest.advanceTimersByTime(getIntervalDelay() - 1);
      expect(db.selectPublishableItems).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(db.selectPublishableItems).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(getIntervalDelay());
      expect(db.selectPublishableItems).toHaveBeenCalledTimes(2);
    });

    test('stops checking once stopListening is called', () => {
      setCustomInterval(null);
      jest.useFakeTimers();
      db.selectPublishableItems.mockResolvedValue({ rows: [] });

      startListening();
      jest.advanceTimersByTime(getIntervalDelay());
      stopListening();
      jest.advanceTimersByTime(getIntervalDelay() * 3);

      expect(db.selectPublishableItems).toHaveBeenCalledTimes(1);
      expect(getInterval()).toBeNull();
    });

    test('no starts listening in intervals for publishable instances if an already interval is set', () => {
      const interval = { someKey: 'interval' };

      setCustomInterval(interval);

      expect(getInterval()).toBeTruthy();

      startListening();

      expect(getInterval()).toEqual(interval);
    });
  });

  describe('handlePublishInstances', () => {
    test('gets publishable instances, publishes and then delete them', () => {
      const response = {
        rows: [
          {
            data: {
              publish: 'some uri',
              at: 1000
            },
            id: 'schedule id'
          }
        ]
      };

      rest.putObject.mockResolvedValue(Promise.resolve({ ok: true, json: jest.fn() }));
      db.selectPublishableItems.mockResolvedValue(Promise.resolve(response));
      db.selectItem.mockResolvedValue(Promise.resolve(response));
      db.deleteItem.mockResolvedValue(Promise.resolve(response));
      db.db = { getMeta: jest.fn(() => Promise.resolve({})), patchMeta: jest.fn( () => Promise.resolve() ) };

      return handlePublishInstances().then(() => {
        expect(db.selectPublishableItems.mock.calls.length).toBe(1);
        expect(rest.putObject.mock.calls.length).toBe(1);
        expect(db.selectItem.mock.calls.length).toBe(1);
        expect(db.deleteItem.mock.calls.length).toBe(1);
      });
    });

    test('publishes and deletes no instances, if there is not publishable instance', () => {
      const response = {
        rows: []
      };

      rest.putObject = jest.fn(instance => instance);
      db.selectPublishableItems.mockResolvedValue(Promise.resolve(response));

      return handlePublishInstances().then(() => {
        expect(db.selectPublishableItems.mock.calls.length).toBe(1);
        expect(rest.putObject.mock.calls.length).toBe(0);
        expect(db.selectItem.mock.calls.length).toBe(0);
        expect(db.deleteItem.mock.calls.length).toBe(0);
      });
    });

    test('puts the schedule of a failed publish back while its row is unchanged', async () => {
      failPublishOf(failedRow);
      db.selectItem.mockResolvedValue({ rows: [{ id: failedRow.id, data: { publish: 'some uri', at: 1000 } }] });

      await expect(handlePublishInstances()).resolves.toBeUndefined();
      expect(db.selectItem).toHaveBeenCalledWith('schedule id');
      expect(db.db.patchMeta.mock.calls[1]).toEqual(['some uri', { scheduled: true, scheduledTime: '2026-01-01T00:00:00.000Z' }]);
      expect(db.deleteItem).not.toHaveBeenCalled();
    });

    test.each([
      ['unscheduled the page (its row is gone)', []],
      ['rescheduled the page (its row has a new time)', [{ id: 'schedule id', data: { publish: 'some uri', at: 2000 } }]]
    ])('leaves the schedule as it is when an editor %s while its publish failed', async (name, rows) => {
      failPublishOf(failedRow);
      db.selectItem.mockResolvedValue({ rows });

      await expect(handlePublishInstances()).resolves.toBeUndefined();
      expect(db.db.patchMeta).toHaveBeenCalledTimes(1);
    });
  });
});
