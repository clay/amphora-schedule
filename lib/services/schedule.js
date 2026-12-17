'use strict';

let interval,
  intervalDelay = 50000 + Math.floor(Math.random() * 10000);

const { getPrefix, replaceVersion, } = require('clayutils'),
  db = require('./db'),
  references = require('./references'),
  buf = require('./buffer'),
  bus = require('./bus'),
  rest = require('./rest'),
  publishProperty = 'publish',
  scheduledAtProperty = 'at',
  {setup, logError} = require('./logger'),
  // looks `log` up each time, so setLog replaces it for the errors too
  errorLogger = (err, context) => logError(log)(err, context),
  failedPublish = Symbol('failed publish'),
  // ids of the rows an earlier interval is still publishing
  publishing = new Set();

var log = setup({ file: __filename });


/**
 * @param {number} value
 */
function setScheduleInterval(value) {
  intervalDelay = value;
}

/**
 * Publishes a scheduled page. Its scheduled flags are cleared first, because amphora's publish
 * saves the page's whole metadata and would otherwise announce it as published and scheduled at
 * once. If the publish fails it rejects, so the row is tried again, and the flags are put back
 * unless an editor unscheduled or rescheduled the page while it ran.
 * @param {string} url
 * @param {function(): Promise<boolean>} [isStillScheduled] whether the schedule is unchanged
 * @returns {Promise}
 */
function publishExternally(url, isStillScheduled = () => Promise.resolve(true)) {
  // runs right away, and a throw becomes a rejection
  return new Promise((resolve) => {
    const published = replaceVersion(url, 'published'),
      uri = replaceVersion(url).replace(/http:\/\/|https:\/\//g, '');

    resolve(db.db.getMeta(uri).then((meta) => {
      const schedule = { scheduled: meta?.scheduled, scheduledTime: meta?.scheduledTime },
        putBack = (err) => isStillScheduled()
          .then((still) => still && db.db.patchMeta(uri, schedule))
          .catch((restoreErr) => errorLogger(restoreErr, { uri }))
          .then(() => { throw err; });

      return db.db.patchMeta(uri, { scheduled: false, scheduledTime: null })
        .then(() => rest.putObject(published).catch(putBack))
        .then((res) => {
          if (!res.ok) {
            // an unread body keeps its connection open
            res.body?.cancel().catch(() => {});

            return putBack(new Error(`failed to publish url from schedule: [${res.status}] ${res.statusText}`));
          }

          return rest.readJson(res);
        });
    }));
  });
}

/**
 * Create the id for the new item
 *
 * NOTE: Do not rely on how this ID is created.  This might (and should) be changed to something more
 * random (like a cid).
 *
 * @param {string} uri
 * @param {object} data
 * @returns {string}
 * @throws Error if missing "at" or "publish" properties
 */
function createScheduleObjectKey(uri, data) {
  const prefix = getPrefix(uri),
    at = data[scheduledAtProperty],
    publish = data[publishProperty];

  // `data` comes out of JSON.parse, so a number is never a boxed Number
  if (typeof at !== 'number') {
    throw new Error('Client: Missing "at" property as number.');
  } else if (!references.isUrl(publish)) {
    throw new Error('Client: Missing "publish" property as valid url.');
  }

  return `${prefix}/_schedule/${buf.encode(publish.replace(/https?:\/\//, ''))}`;
}

/**
 * NOTE:  We _cannot_ delete without knowing the thing that was published because we need to delete
 * the @scheduled location as well.
 *
 * @param {string} uri
 * @returns {Promise}
 */
function del(uri) {
  return db.selectItem(uri)
    .then((response) => {
      const data = response.rows.length ? response.rows[0].data : {},
        publish = data[publishProperty];

      if (publish) {
        return db.deleteItem(uri).then(() => data);
      } else {
        return Promise.resolve(data); // TODO: Some meaningful message
      }
    }).catch(errorLogger);
}

/**
 * Delete a schedule item from the db and update the metadata of the item that was scheduled
 *
 * @param {String} uri
 * @param {Object} user={}
 * @returns {Promise}
 */
function unschedule(uri, user) {
  let pageUri;

  return del(uri)
    .then((data) => {
      const publish = data[publishProperty];

      pageUri = publish.replace(/http:\/\/|https:\/\//g, '');

      return db.db.getMeta(pageUri);
    })
    .then((meta) => {
      // update the page's metadata
      meta.scheduled = false;
      meta.scheduledTime = null;
      meta.history.push({
        action: 'unschedule',
        users: [user],
        timestamp: new Date().toISOString()
      });

      return db.db.patchMeta(pageUri, meta);
    })
    .then(() => {
      bus.publish('unschedulePage', { uri: pageUri, user });

      return {
        unscheduledUri: pageUri
      };
    })
    .catch((e) => {
      errorLogger(e);

      return {};
    });
}

/**
 * Create a schedule item to publish something in the future
 * @param {string} uri
 * @param {object} data
 * @param {object} user
 * @returns {Promise}
 */
function post(uri, data, user) {
  const reference = createScheduleObjectKey(uri, data),
    at = data[scheduledAtProperty],
    publish = data[publishProperty],
    pageUri = publish.replace(/http:\/\/|https:\/\//g, '');

  // first, insert data into schedule table
  return db.insertItem(reference, data)
    .then(() => db.db.getMeta(pageUri)) // then, update the page's metadata
    .then((meta) => {
      meta.scheduled = true;
      meta.scheduledTime = new Date(at).toISOString();
      meta.history.push({
        action: 'schedule',
        users: [user],
        timestamp: new Date().toISOString()
      });

      return db.db.patchMeta(pageUri, meta);
    })
    .then(() => {
      bus.publish('schedulePage', { uri: pageUri, data, user });

      return data;
    })
    .catch(errorLogger);
}

/**
 * Gets a scheduled item.
 * @param {string} uri
 * @return {Promise}
 */
function getScheduleItem(uri) {
  return db.selectItem(uri)
    .then((data) => data.rows.length ? data.rows[0] : {})
    .catch(errorLogger);
}

/**
 * Gets the scheduled items of a site.
 * @param {string} uri
 * @return {Promise<T | void>}
 */
function getScheduleList(uri) {
  const prefix = getPrefix(uri);

  return db.selectItemsFromSite(prefix)
    .then((data) => data.rows)
    .catch(errorLogger);
}

/**
 * Starts waiting for things to publish (but only if we're not already listening)
 */
function startListening() {
  if (!interval) {
    interval = setInterval(handlePublishInstances, intervalDelay);
  }
}

/**
 * Publishes a scheduled item and deletes it once published. A failure is logged with the item it
 * belongs to, and leaves the item to be tried again at the next interval.
 * @param {Object} instance a row of the schedule table
 * @return {Promise<Object|Symbol>} what was deleted, or failedPublish when it failed
 */
function publishInstance(instance) {
  // false once an editor has unscheduled the page (its row is gone) or rescheduled it (a new time)
  const isStillScheduled = () => db.selectItem(instance.id)
    .then(({ rows }) => rows.length > 0 && rows[0].data.at === instance.data.at);

  publishing.add(instance.id);

  return new Promise((resolve) => resolve(publishExternally(instance.data.publish, isStillScheduled).then(() => del(instance.id))))
    .catch((err) => {
      errorLogger(err, { id: instance.id, publish: instance.data && instance.data.publish });

      return failedPublish;
    })
    .finally(() => {
      publishing.delete(instance.id);
    });
}

/**
 * Handles the schedule item publishing. A row is due until it is deleted, so one that an earlier
 * interval is still publishing (a slow publish can outlast the interval) is left to that one.
 * @return {Promise<Object[]|undefined>} what was deleted, or nothing if the query or any of the
 *   publishes failed (each failure is logged as it happens)
 */
function handlePublishInstances() {
  const now = new Date().getTime();

  return db.selectPublishableItems(now)
    .then((response) => Promise.all(response.rows.filter((row) => !publishing.has(row.id)).map(publishInstance)))
    .then((results) => results.includes(failedPublish) ? undefined : results)
    .catch(errorLogger);
}

/**
 * Stops waiting for things to publish
 */
function stopListening() {
  if (interval) {
    clearInterval(interval);
    interval = null;
  }
}

module.exports.post = post;
module.exports.unschedule = unschedule;
module.exports.getScheduleItem = getScheduleItem;
module.exports.getScheduleList = getScheduleList;
module.exports.startListening = startListening;
module.exports.stopListening = stopListening;
module.exports.setScheduleInterval = setScheduleInterval;

// For testing
module.exports.del = del;
module.exports.createScheduleObjectKey = createScheduleObjectKey;
module.exports.getIntervalDelay = () => intervalDelay;
module.exports.publishExternally = publishExternally;
module.exports.getPrefix = getPrefix;
module.exports.getInterval = () => interval;
module.exports.setCustomInterval = (mock) => interval = mock;
module.exports.handlePublishInstances = handlePublishInstances;
module.exports.setLog = mock => log = mock;
