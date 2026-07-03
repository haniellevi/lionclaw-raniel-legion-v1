/**
 * Seed MCPs remotos nativos do LionClaw.
 *
 * Fonte unica de verdade dos MCPs remotos (HTTP/SSE via `mcp-remote`) que
 * shipam com o app. Sao registrados em TODO install no boot (ver index.ts),
 * com `isActive:false` ate o usuario conectar no Vault. Adicionar um novo MCP
 * remoto nativo = uma entrada aqui (mesmo padrao do registry de seed agents).
 *
 * Os wrappers sao gerados por install (caminho via getLionClawHome dentro de
 * cada *-auth.ts), entao sao portaveis entre maquinas/OS.
 */
import { getHiggsfieldRemoteMcpDescriptor } from './higgsfield-auth';
import { getBlotatoRemoteMcpDescriptor, BLOTATO_API_KEY_SECRET } from './blotato-auth';
import { ensureRemoteMcpWrapperSync } from './remote-mcp-wrapper';

export interface RemoteSeedMcp {
  id: string;
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  /** isActive inicial em fresh install. Sempre false: sobe desativado ate conectar. */
  isActive: boolean;
}

/**
 * Garante os wrappers no runtime e retorna as definicoes dos MCPs remotos seed.
 * Chamado uma vez no boot.
 */
export function getRemoteSeedMcps(): RemoteSeedMcp[] {
  return [
    {
      id: 'higgsfield',
      name: 'Higgsfield (Imagens & Videos)',
      command: 'node',
      args: [ensureRemoteMcpWrapperSync(getHiggsfieldRemoteMcpDescriptor())],
      envKeys: [],
      isActive: false,
    },
    {
      id: 'blotato',
      name: 'Blotato (Social Posting)',
      command: 'node',
      args: [ensureRemoteMcpWrapperSync(getBlotatoRemoteMcpDescriptor())],
      envKeys: [BLOTATO_API_KEY_SECRET],
      isActive: false,
    },
  ];
}
