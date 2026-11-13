import test from 'node:test';
import assert from 'node:assert/strict';
import { trackerHost } from '../src/clients/tracker';

test('trackerHost shortens announce URLs and hosts', () => {
  assert.equal(trackerHost('udp://tracker.opentrackr.org:1337/announce'), 'opentrackr.org');
  assert.equal(trackerHost('https://tracker.example.co.uk/a/b/announce?passkey=x'), 'example.co.uk');
  assert.equal(trackerHost('HTTP://Tracker.Example.COM./announce'), 'example.com');
  assert.equal(trackerHost('linuxmint.com'), 'linuxmint.com', 'Deluge already gives a host');
  assert.equal(trackerHost('open.tracker.cl:1337'), 'tracker.cl');
  assert.equal(trackerHost('udp://93.158.213.92:1337/announce'), '93.158.213.92');
  assert.equal(trackerHost('http://[2001:db8::1]:6969/announce'), '2001:db8::1');
  assert.equal(trackerHost(''), '');
  assert.equal(trackerHost(undefined), '');
  assert.equal(trackerHost('http://'), '');
});
