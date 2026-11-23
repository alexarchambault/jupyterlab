/*
 * Copyright (c) Jupyter Development Team.
 * Distributed under the terms of the Modified BSD License.
 */

import { PromiseDelegate } from '@lumino/coreutils';

import type * as lsp from 'vscode-languageserver-protocol';
import type { MessageConnection } from 'vscode-ws-jsonrpc';

import { LSPConnection } from '../src/connection';
import { Method } from '../src/tokens';

class TestLSPConnection extends LSPConnection {
  initialize(connection: MessageConnection): void {
    this.connection = connection;
    this._isConnected = true;
    this._isInitialized = true;
  }

  initializeProgress(connection: MessageConnection, socket: WebSocket): void {
    this.initialize(connection);
    this.connect(socket);
    this.afterInitialized();
  }
}

/**
 * A connection to a fake language server that reports work done progress.
 */
interface IProgressServer {
  connection: TestLSPConnection;
  changed: jest.Mock;
  create(token: lsp.ProgressToken): Promise<unknown>;
  progress(token: lsp.ProgressToken, value: unknown): void;
  closeTransport(): void;
  transportDispose: jest.Mock;
  socketClose: jest.Mock;
}

async function createProgressServer(): Promise<IProgressServer> {
  const connection = createConnection(jest.fn());
  const requestHandlers = new Map<string, (params: unknown) => unknown>();
  const notificationHandlers = new Map<string, (params: unknown) => void>();
  const closeHandlers: (() => void)[] = [];
  const disposable = { dispose: jest.fn() };
  const transportDispose = jest.fn();
  const socketClose = jest.fn();
  connection.initializeProgress(
    {
      onRequest: (method: string, handler: (params: unknown) => unknown) => {
        requestHandlers.set(method, handler);
        return disposable;
      },
      onNotification: (method: string, handler: (params: unknown) => void) => {
        notificationHandlers.set(method, handler);
        return disposable;
      },
      onClose: (handler: () => void) => {
        closeHandlers.push(handler);
        return disposable;
      },
      onError: () => disposable,
      dispose: transportDispose
    } as unknown as MessageConnection,
    { close: socketClose } as unknown as WebSocket
  );
  // Let `connect()` register its transport close handler.
  await new Promise(resolve => setTimeout(resolve, 0));
  const changed = jest.fn();
  connection.workDoneProgressChanged.connect(changed);
  return {
    connection,
    changed,
    create: async token =>
      requestHandlers.get('window/workDoneProgress/create')!({ token }),
    progress: (token, value) =>
      notificationHandlers.get('$/progress')!({ token, value }),
    closeTransport: () => closeHandlers.forEach(handler => handler()),
    transportDispose,
    socketClose
  };
}

function createConnection(sendRequest: jest.Mock): TestLSPConnection {
  const connection = new TestLSPConnection({
    capabilities: {},
    languageId: '',
    rootUri: '',
    serverUri: ''
  });
  connection.initialize({ sendRequest } as unknown as MessageConnection);
  return connection;
}

function createHoverParams() {
  return {
    textDocument: { uri: 'file:///test.py' },
    position: { line: 0, character: 0 }
  };
}

describe('LSPConnection', () => {
  describe('#workDoneProgress', () => {
    it('should store begun progress and notify subscribers', async () => {
      const server = await createProgressServer();
      await expect(server.create('index')).resolves.toBeNull();

      server.progress('index', {
        kind: 'begin',
        title: 'Indexing',
        message: 'Scanning',
        percentage: 10
      });

      expect(server.connection.workDoneProgress.get('index')).toEqual({
        title: 'Indexing',
        message: 'Scanning',
        percentage: 10
      });
      expect(server.changed).toHaveBeenCalledTimes(1);
    });

    it('should update reported fields and keep omitted ones', async () => {
      const server = await createProgressServer();
      await server.create('index');
      server.progress('index', {
        kind: 'begin',
        title: 'Indexing',
        message: 'Scanning',
        percentage: 10
      });

      server.progress('index', { kind: 'report', message: '', percentage: 0 });
      expect(server.connection.workDoneProgress.get('index')).toEqual({
        title: 'Indexing',
        message: '',
        percentage: 0
      });

      server.progress('index', { kind: 'report' });
      expect(server.connection.workDoneProgress.get('index')).toEqual({
        title: 'Indexing',
        message: '',
        percentage: 0
      });
      expect(server.changed).toHaveBeenCalledTimes(3);
    });

    it('should remove ended progress and ignore its token afterwards', async () => {
      const server = await createProgressServer();
      await server.create('index');
      server.progress('index', { kind: 'begin', title: 'Indexing' });

      server.progress('index', { kind: 'end' });
      server.progress('index', { kind: 'begin', title: 'Indexing' });

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).toHaveBeenCalledTimes(2);
    });

    it('should not notify subscribers when progress ends without beginning', async () => {
      const server = await createProgressServer();
      await server.create('index');

      server.progress('index', { kind: 'end' });
      server.progress('index', { kind: 'begin', title: 'Indexing' });

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).not.toHaveBeenCalled();
    });

    it.each([null, 'Indexing', [], { kind: 'unknown' }])(
      'should ignore progress with the value %p',
      async value => {
        const server = await createProgressServer();
        await server.create('index');
        const error = jest.spyOn(console, 'error').mockImplementation();
        try {
          server.progress('index', value);

          expect(error).not.toHaveBeenCalled();
        } finally {
          error.mockRestore();
        }
        expect(server.connection.workDoneProgress.size).toBe(0);
        expect(server.changed).not.toHaveBeenCalled();
      }
    );

    it('should ignore progress with tokens the server did not create', async () => {
      const server = await createProgressServer();

      server.progress('request', { kind: 'begin', title: 'Searching' });

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).not.toHaveBeenCalled();
    });

    it('should ignore reports before progress begins', async () => {
      const server = await createProgressServer();
      await server.create('index');

      server.progress('index', { kind: 'report', message: 'Scanning' });

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).not.toHaveBeenCalled();
    });

    it('should track concurrent progress by token', async () => {
      const server = await createProgressServer();
      await server.create('index');
      await server.create(1);

      server.progress('index', { kind: 'begin', title: 'Indexing' });
      server.progress(1, { kind: 'begin', title: 'Linting' });
      server.progress('index', { kind: 'end' });

      expect([...server.connection.workDoneProgress]).toEqual([
        [1, { title: 'Linting' }]
      ]);
    });
  });

  describe('#connect()', () => {
    it('should clear reported progress when the transport closes', async () => {
      const server = await createProgressServer();
      await server.create('index');
      server.progress('index', { kind: 'begin', title: 'Indexing' });
      server.changed.mockClear();

      server.closeTransport();

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).toHaveBeenCalledTimes(1);
    });
  });

  describe('#close()', () => {
    it('should clear reported progress and notify subscribers', async () => {
      const server = await createProgressServer();
      await server.create('index');
      server.progress('index', { kind: 'begin', title: 'Indexing' });
      server.changed.mockClear();

      server.connection.close();

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).toHaveBeenCalledTimes(1);
      expect(server.transportDispose).toHaveBeenCalled();
      expect(server.socketClose).toHaveBeenCalled();
    });

    it('should not notify subscribers without reported progress', async () => {
      const server = await createProgressServer();

      server.connection.close();

      expect(server.changed).not.toHaveBeenCalled();
    });
  });

  describe('#dispose()', () => {
    it('should clear reported progress and notify subscribers', async () => {
      const server = await createProgressServer();
      await server.create('index');
      server.progress('index', { kind: 'begin', title: 'Indexing' });
      server.changed.mockClear();

      server.connection.dispose();

      expect(server.connection.workDoneProgress.size).toBe(0);
      expect(server.changed).toHaveBeenCalledTimes(1);
    });
  });

  describe('#request()', () => {
    it('should forward a client request and return its result', async () => {
      const expected = { contents: 'result' };
      const sendRequest = jest.fn().mockResolvedValue(expected);
      const connection = createConnection(sendRequest);
      const params = createHoverParams();

      const result = await connection.request(
        Method.ClientRequest.HOVER,
        params
      );

      expect(result).toBe(expected);
      expect(sendRequest).toHaveBeenCalledWith(
        Method.ClientRequest.HOVER,
        params
      );
    });

    it('should propagate request errors', async () => {
      const expected = new Error('Request failed');
      const connection = createConnection(
        jest.fn().mockRejectedValue(expected)
      );

      await expect(
        connection.request(Method.ClientRequest.HOVER, createHoverParams())
      ).rejects.toBe(expected);
    });

    it('should reject requests before the connection is ready', async () => {
      const connection = new LSPConnection({
        capabilities: {},
        languageId: '',
        rootUri: '',
        serverUri: ''
      });

      await expect(
        connection.request(Method.ClientRequest.HOVER, createHoverParams())
      ).rejects.toThrow(
        'Cannot send an LSP request before the connection is ready.'
      );
    });

    it('should reject requests after the connection is disposed', async () => {
      const connection = new LSPConnection({
        capabilities: {},
        languageId: '',
        rootUri: '',
        serverUri: ''
      });
      connection.dispose();

      await expect(
        connection.request(Method.ClientRequest.HOVER, createHoverParams())
      ).rejects.toThrow('Cannot send an LSP request on a disposed connection.');
    });

    it('should cancel a request with the provided signal', async () => {
      const response = new PromiseDelegate<unknown>();
      const sendRequest = jest.fn().mockReturnValue(response.promise);
      const connection = createConnection(sendRequest);
      const controller = new AbortController();
      const reason = new Error('Timed out');

      const request = connection.request(
        Method.ClientRequest.HOVER,
        createHoverParams(),
        {
          signal: controller.signal
        }
      );
      const cancellationToken = sendRequest.mock.calls[0][2];
      const onCancellationRequested = jest.fn();
      const disposable = cancellationToken.onCancellationRequested(
        onCancellationRequested
      );
      expect(cancellationToken.isCancellationRequested).toBe(false);

      controller.abort(reason);

      expect(cancellationToken.isCancellationRequested).toBe(true);
      expect(onCancellationRequested).toHaveBeenCalledTimes(1);
      await expect(request).rejects.toBe(reason);
      disposable.dispose();
      response.resolve(undefined);
    });

    it('should not send a request with an already aborted signal', async () => {
      const sendRequest = jest.fn();
      const connection = createConnection(sendRequest);
      const controller = new AbortController();
      controller.abort();

      await expect(
        connection.request(Method.ClientRequest.HOVER, createHoverParams(), {
          signal: controller.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(sendRequest).not.toHaveBeenCalled();
    });
  });
});
