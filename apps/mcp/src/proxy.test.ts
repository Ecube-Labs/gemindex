import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { AuthRejectedError, isAuthRejection, startProxy } from './proxy.js';

describe('isAuthRejection', () => {
  const res = (status: number, type: string) =>
    new Response(null, { status, headers: { 'content-type': type } });

  it('treats the oauth2-proxy sign-in page, 401/403 and redirects as a rejection', () => {
    assert.equal(isAuthRejection(res(200, 'text/html; charset=utf-8')), true);
    assert.equal(isAuthRejection(res(401, 'application/json')), true);
    assert.equal(isAuthRejection(res(403, 'text/plain')), true);
    assert.equal(isAuthRejection(new Response(null, { status: 302 })), true);
  });

  it('accepts MCP responses', () => {
    assert.equal(isAuthRejection(res(200, 'application/json')), false);
    assert.equal(isAuthRejection(res(200, 'text/event-stream')), false);
    assert.equal(isAuthRejection(res(202, '')), false);
  });

  it('reports a gateway error page as an error, not as a rejected cookie', () => {
    assert.equal(isAuthRejection(res(502, 'text/html')), false);
    assert.equal(isAuthRejection(res(503, 'text/html; charset=utf-8')), false);
  });
});

describe('startProxy against oauth2-proxy', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  it('fails with AuthRejectedError when the cookie gets the sign-in page', async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Sign In</title>');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await assert.rejects(startProxy(`http://127.0.0.1:${port}`, 'revoked'), AuthRejectedError);
  });
});
