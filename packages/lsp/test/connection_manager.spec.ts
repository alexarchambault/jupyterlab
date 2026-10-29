/*
 * Copyright (c) Jupyter Development Team.
 * Distributed under the terms of the Modified BSD License.
 */

import { LabShell } from '@jupyterlab/application';
import {
  DocumentConnectionManager,
  LanguageServerManager,
  VirtualDocument,
  WidgetLSPAdapterTracker
} from '@jupyterlab/lsp';
import type { ILanguageServerProvider } from '@jupyterlab/lsp';
import { ServerConnection } from '@jupyterlab/services';
import { PromiseDelegate } from '@lumino/coreutils';
import { LSPConnection } from '../src/connection';

jest.mock('@jupyterlab/notebook');

const spy = jest.spyOn(ServerConnection, 'makeRequest');
const specs = {
  /* eslint-disable */
  pyls: {
    argv: [''],
    display_name: 'pyls',
    env: {},
    languages: ['python'],
    mime_types: ['text/python', 'text/x-ipython'],
    version: 2
  }
  /* eslint-enable  */
};
const sessions = {
  /* eslint-disable */
  pyls: {
    handler_count: 0,
    last_handler_message_at: null,
    last_server_message_at: null,
    spec: specs.pyls,
    status: 'not_started'
  }
  /* eslint-enable  */
};
spy.mockImplementation((status, method, setting) => {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => ({
      sessions,
      specs,
      version: 2
    })
  }) as any;
});

describe('@jupyterlab/lsp', () => {
  describe('LSPConnection', () => {
    let manager: DocumentConnectionManager;
    let languageServerManager: LanguageServerManager;
    let document: VirtualDocument;
    beforeEach(() => {
      languageServerManager = new LanguageServerManager({});
      manager = new DocumentConnectionManager({
        languageServerManager,
        adapterTracker: new WidgetLSPAdapterTracker({
          shell: new LabShell()
        })
      });
      document = new VirtualDocument({
        language: 'python',
        path: 'test.ipynb',
        foreignCodeExtractors: null as any,
        standalone: false,
        fileExtension: 'py',
        hasLspSupportedFile: false
      });
    });
    describe('#connectDocumentSignals', () => {
      it('should connect virtual document signals', () => {
        const cb = jest.fn();
        manager.documentsChanged.connect(cb);
        manager.connectDocumentSignals(document);
        expect(manager.documents.has(document.uri)).toEqual(true);
        expect(cb).toHaveBeenCalled();
      });
    });
    describe('#disconnectDocumentSignals', () => {
      it('should disconnect virtual document signals', () => {
        manager.connectDocumentSignals(document);
        expect(manager.documents.has(document.uri)).toEqual(true);
        manager.disconnectDocumentSignals(document);
        expect(manager.documents.has(document.uri)).toEqual(false);
      });
    });
    describe('#onForeignDocumentClosed', () => {
      it('should unregister and disconnect document', () => {
        manager.unregisterDocument = jest.fn();
        manager.disconnectDocumentSignals = jest.fn();
        manager.onForeignDocumentClosed(null as any, {
          foreignDocument: document,
          parentHost: document
        });
        expect(manager.unregisterDocument).toHaveBeenCalled();
        expect(manager.disconnectDocumentSignals).toHaveBeenCalled();
      });
    });
    describe('#dispose()', () => {
      it('should dispose of an uninitialized connection without errors', () => {
        const connection = new LSPConnection({
          capabilities: {},
          languageId: '',
          rootUri: '',
          serverUri: ''
        });
        connection.dispose();
        expect(connection.isDisposed).toBe(true);
      });
    });
    describe('#connect()', () => {
      it('should use provider transport when available', async () => {
        /* eslint-disable camelcase */
        const runtimeSpec = {
          argv: [''],
          display_name: 'pyright',
          env: {},
          languages: ['python'],
          mime_types: ['text/python'],
          version: 2
        };
        const runtimeSpecs = {
          pyright: runtimeSpec
        };
        const runtimeSessions = {
          pyright: {
            handler_count: 0,
            last_handler_message_at: null,
            last_server_message_at: null,
            spec: runtimeSpec,
            status: 'started'
          }
        };
        /* eslint-enable camelcase */
        const socket = { close: jest.fn() } as any as WebSocket;
        const transportFactory = jest.fn(
          (_options: ILanguageServerProvider.ITransportOptions) => socket
        );
        const provider: ILanguageServerProvider = {
          id: 'test-provider',
          fetch: async () => ({
            sessions: runtimeSessions as any,
            specs: runtimeSpecs as any,
            transport: { pyright: transportFactory }
          })
        };
        const defaultImplementation = spy.getMockImplementation();
        spy.mockImplementation(() => {
          return Promise.reject(new Error('offline'));
        });

        try {
          languageServerManager.setConfiguration({
            pyright: { rank: 100 }
          } as any);
          languageServerManager.registerProvider(provider);
          await languageServerManager.fetchSessions();
          const connection = await (manager as any)._connectSocket({
            capabilities: {},
            hasLspSupportedFile: false,
            language: 'python',
            virtualDocument: document
          });

          expect(transportFactory).toHaveBeenCalledWith(
            expect.objectContaining({
              languageServerId: 'pyright',
              settings: languageServerManager.settings
            })
          );
          expect(transportFactory.mock.calls[0][0].socketUrl).toContain(
            'lsp/ws/pyright'
          );
          expect((connection as any).socket).toBe(socket);
          expect(connection).toBeDefined();
        } finally {
          manager.disconnect('pyright' as any);
          spy.mockImplementation(defaultImplementation!);
        }
      });

      it('should deduplicate concurrent connects for the same URI', async () => {
        const connectPromise = new PromiseDelegate<LSPConnection | undefined>();
        const connection = { isReady: true } as LSPConnection;
        const connectSocketSpy = jest
          .spyOn(manager as any, '_connectSocket')
          .mockReturnValue(connectPromise.promise);

        const connectedSlot = jest.fn();
        manager.connected.connect(connectedSlot);

        const options = {
          capabilities: {},
          virtualDocument: document,
          language: document.language,
          hasLspSupportedFile: document.hasLspSupportedFile
        };

        const firstConnect = manager.connect(options);
        const secondConnect = manager.connect(options);

        expect(connectSocketSpy).toHaveBeenCalledTimes(1);

        connectPromise.resolve(connection);

        await expect(firstConnect).resolves.toBe(connection);
        await expect(secondConnect).resolves.toBe(connection);
        expect(connectedSlot).toHaveBeenCalledTimes(1);
      });

      it('should connect a replacement document while its old server is initializing', async () => {
        const oldConnection = {
          isReady: false,
          dispose: jest.fn()
        } as unknown as NonNullable<ReturnType<typeof manager.connections.get>>;
        const replacementConnection = { isReady: true } as LSPConnection;
        const replacement = new VirtualDocument({
          language: document.language,
          path: document.path,
          foreignCodeExtractors: null as any,
          standalone: false,
          fileExtension: 'py',
          hasLspSupportedFile: false
        });
        const connectSocketSpy = jest
          .spyOn(manager as any, '_connectSocket')
          .mockImplementationOnce(async () => {
            manager.connections.set(document.uri, oldConnection);
            return oldConnection;
          })
          .mockResolvedValueOnce(replacementConnection);
        const connectedSlot = jest.fn();
        manager.connected.connect(connectedSlot);
        const options = {
          capabilities: {},
          virtualDocument: document,
          language: document.language,
          hasLspSupportedFile: document.hasLspSupportedFile
        };

        const oldConnect = manager.connect(options, 0.15, 0);
        manager.unregisterDocument(document.uri);
        document.dispose();
        const newConnect = manager.connect({
          ...options,
          virtualDocument: replacement
        });

        await expect(newConnect).resolves.toBe(replacementConnection);
        await expect(oldConnect).resolves.toBeUndefined();
        expect(connectSocketSpy).toHaveBeenCalledTimes(2);
        expect(connectedSlot).toHaveBeenCalledTimes(1);
        expect(oldConnection.dispose).toHaveBeenCalledTimes(1);
        replacement.dispose();
      });

      describe('with a document unregistered while connecting', () => {
        let socket: WebSocket;
        let defaultImplementation: ReturnType<typeof spy.getMockImplementation>;
        let options: Parameters<typeof manager.connect>[0];

        beforeEach(async () => {
          /* eslint-disable camelcase */
          const runtimeSpec = {
            argv: [''],
            display_name: 'pyright',
            env: {},
            languages: ['python'],
            mime_types: ['text/python'],
            version: 2
          };
          socket = { close: jest.fn() } as any as WebSocket;
          defaultImplementation = spy.getMockImplementation();
          spy.mockImplementation(() => Promise.reject(new Error('offline')));
          languageServerManager.setConfiguration({
            pyright: { rank: 100 }
          } as any);
          languageServerManager.registerProvider({
            id: 'test-provider',
            fetch: async () => ({
              specs: { pyright: runtimeSpec } as any,
              sessions: {
                pyright: {
                  handler_count: 0,
                  last_handler_message_at: null,
                  last_server_message_at: null,
                  spec: runtimeSpec,
                  status: 'started'
                }
              } as any,
              transport: { pyright: () => socket }
            })
          });
          /* eslint-enable camelcase */
          await languageServerManager.fetchSessions();
          options = {
            capabilities: {},
            virtualDocument: document,
            language: document.language,
            hasLspSupportedFile: document.hasLspSupportedFile
          };
        });

        afterEach(() => {
          manager.disconnect('pyright' as any);
          spy.mockImplementation(defaultImplementation!);
        });

        it('should close the connection that no document uses', async () => {
          const connect = manager.connect(options);
          manager.unregisterDocument(document.uri);

          await expect(connect).resolves.toBeUndefined();
          expect(socket.close).toHaveBeenCalled();
          expect(manager.connections.size).toBe(0);
        });

        it('should keep the connection that a replacement document uses', async () => {
          const replacement = new VirtualDocument({
            language: document.language,
            path: document.path,
            foreignCodeExtractors: null as any,
            standalone: false,
            fileExtension: 'py',
            hasLspSupportedFile: false
          });
          const connect = manager.connect(options);
          manager.unregisterDocument(document.uri);
          const replacementConnect = manager.connect(
            { ...options, virtualDocument: replacement },
            0.15,
            0
          );

          await expect(connect).resolves.toBeUndefined();
          await replacementConnect;
          const connection = manager.connections.get(replacement.uri);
          expect(connection?.isDisposed).toBe(false);
          expect(socket.close).not.toHaveBeenCalled();
          replacement.dispose();
        });
      });

      it('should clear pending connect state when a connect fails', async () => {
        const connection = { isReady: true } as LSPConnection;
        const connectSocketSpy = jest
          .spyOn(manager as any, '_connectSocket')
          .mockRejectedValueOnce(new Error('connect failed'))
          .mockResolvedValueOnce(connection);

        const options = {
          capabilities: {},
          virtualDocument: document,
          language: document.language,
          hasLspSupportedFile: document.hasLspSupportedFile
        };

        await expect(manager.connect(options)).rejects.toThrow(
          'connect failed'
        );
        await expect(manager.connect(options)).resolves.toBe(connection);
        expect(connectSocketSpy).toHaveBeenCalledTimes(2);
      });
    });
  });
});
