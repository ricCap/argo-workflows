import * as superagent from 'superagent';

import * as base from '../base';
import requests from './requests';

// A minimal XMLHttpRequest that records what the request sent and answers
// with a canned response. superagent's browser build talks to the server only
// through XMLHttpRequest, so these tests exercise the code the UI ships.
class FakeXHR {
    public static last: FakeXHR;
    public static respondWith = {status: 200, body: '', contentType: 'application/json'};

    public method: string;
    public url: string;
    public headers: {[name: string]: string} = {};
    public body: any;
    public readyState = 0;
    public status = 0;
    public statusText = '';
    public responseText = '';
    public responseType = '';
    private listeners: {[event: string]: Array<() => void>} = {};

    constructor() {
        FakeXHR.last = this;
    }

    public addEventListener(event: string, listener: () => void) {
        (this.listeners[event] = this.listeners[event] || []).push(listener);
    }

    public open(method: string, url: string) {
        this.method = method;
        this.url = url;
    }

    public setRequestHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
    }

    public getAllResponseHeaders() {
        return `content-type: ${FakeXHR.respondWith.contentType}\r\n`;
    }

    public getResponseHeader(name: string) {
        return name.toLowerCase() === 'content-type' ? FakeXHR.respondWith.contentType : null;
    }

    public send(body: any) {
        this.body = body;
        setTimeout(() => {
            this.status = FakeXHR.respondWith.status;
            this.responseText = FakeXHR.respondWith.body;
            this.readyState = 4;
            (this.listeners.readystatechange || []).forEach(listener => listener());
        });
    }

    public abort() {}
}

describe('requests', () => {
    const originalXHR = window.XMLHttpRequest;

    beforeEach(() => {
        (window as any).XMLHttpRequest = FakeXHR;
        FakeXHR.respondWith = {status: 200, body: '', contentType: 'application/json'};
        window.history.pushState({}, '', '/workflows?namespace=argo');
    });

    afterEach(() => {
        (window as any).XMLHttpRequest = originalXHR;
        jest.restoreAllMocks();
    });

    test('Jest loads the superagent browser build, which has no Node-only redirect handling', () => {
        expect(typeof superagent.get).toBe('function');
        expect((superagent as any).Request.prototype._redirect).toBeUndefined();
    });

    test('get parses a JSON response body', async () => {
        FakeXHR.respondWith.body = JSON.stringify({managedNamespace: 'argo'});

        const res = await requests.get('api/v1/info');

        expect(FakeXHR.last.method).toBe('GET');
        expect(FakeXHR.last.url).toBe('/api/v1/info');
        expect(res.body).toEqual({managedNamespace: 'argo'});
    });

    test('post sends a JSON body', async () => {
        FakeXHR.respondWith.body = '{}';

        await requests.post('api/v1/tracking/event').send({name: 'test'});

        expect(FakeXHR.last.method).toBe('POST');
        expect(FakeXHR.last.headers['content-type']).toBe('application/json');
        expect(JSON.parse(FakeXHR.last.body)).toEqual({name: 'test'});
    });

    test.each([
        ['put', 'PUT'],
        ['patch', 'PATCH'],
        ['delete', 'DELETE']
    ] as const)('%s uses the %s method', async (fn, method) => {
        FakeXHR.respondWith.body = '{}';

        await requests[fn]('api/v1/workflows/argo/my-wf');

        expect(FakeXHR.last.method).toBe(method);
        expect(FakeXHR.last.url).toBe('/api/v1/workflows/argo/my-wf');
    });

    test('an error response rejects with the status and the parsed body', async () => {
        FakeXHR.respondWith = {status: 500, body: JSON.stringify({message: 'boom'}), contentType: 'application/json'};

        const err = await requests.get('api/v1/info').catch(e => e);

        expect(err.status).toBe(500);
        expect(err.response.body).toEqual({message: 'boom'});
    });

    test('a 401 response redirects to the login page with the current path', async () => {
        FakeXHR.respondWith = {status: 401, body: '{}', contentType: 'application/json'};
        const loginUrl = jest.spyOn(base, 'uiUrlWithParams');
        jest.spyOn(console, 'error').mockImplementation(() => undefined); // jsdom does not implement navigation

        const err = await requests.get('api/v1/info').catch(e => e);

        expect(err.status).toBe(401);
        expect(loginUrl).toHaveBeenCalledTimes(1);
        const [path, params] = loginUrl.mock.calls[0];
        expect(path).toBe('login');
        expect(params.get('redirect')).toBe('/workflows?namespace=argo');
    });

    test('a 401 response on the login page does not redirect again', async () => {
        FakeXHR.respondWith = {status: 401, body: '{}', contentType: 'application/json'};
        window.history.pushState({}, '', '/login');
        const loginUrl = jest.spyOn(base, 'uiUrlWithParams');

        const err = await requests.get('api/v1/userinfo').catch(e => e);

        expect(err.status).toBe(401);
        expect(loginUrl).not.toHaveBeenCalled();
    });
});
