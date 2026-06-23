import pino from 'pino';
import path from 'path';
import { getLionClawHome } from './paths';

const isDev = process.env.NODE_ENV === 'development';
const basePath = getLionClawHome();

// [TEMP - instrumentacao de validacao, REMOVER depois] Em dev, alem do terminal,
// grava TODOS os logs (nivel debug) num arquivo legivel para captura/compartilhamento.
// Em producao isso ja acontece em data/lionclaw.log. Para limpar uma captura, apague
// o arquivo antes de iniciar o dev. Para desligar so este recurso sem remover o codigo,
// rode com LIONCLAW_NO_DEV_LOG=1.
const devLogFile = path.join(basePath, 'data', 'lionclaw-dev.log');
const devLogEnabled = isDev && process.env.LIONCLAW_NO_DEV_LOG !== '1';

const prettyTerminal = {
  target: 'pino-pretty',
  options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
};
const prettyFile = {
  target: 'pino-pretty',
  // colorize:false -> arquivo sem codigos ANSI, no mesmo formato legivel do terminal.
  options: {
    colorize: false,
    translateTime: 'HH:MM:ss',
    ignore: 'pid,hostname',
    destination: devLogFile,
    mkdir: true,
  },
};

const transport = isDev
  ? pino.transport({
      targets: devLogEnabled ? [prettyTerminal, prettyFile] : [prettyTerminal],
    })
  : pino.transport({
      target: 'pino/file',
      options: { destination: path.join(basePath, 'data', 'lionclaw.log') },
    });

const rootLogger = pino(
  {
    level: isDev ? 'debug' : 'info',
  },
  transport,
);

if (devLogEnabled) {
  // [TEMP] anuncia o caminho absoluto do arquivo de log de validacao.
  rootLogger.info({ devLogFile }, '[temp] dev log file ativo (remover apos validacao)');
}

export function createLogger(module: string): pino.Logger {
  return rootLogger.child({ module });
}

export { rootLogger };
