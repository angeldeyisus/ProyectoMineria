import { TLSSocket } from 'node:tls';
import {
  isControllerIdentity,
  isServiceIdentity,
  isVehicleIdentity,
  MvtsIdentity
} from './SecurityPolicy';

/**
 * Leer el CN SOLO después de que Node.js haya validado la cadena del par.
 * No usar nombres declarados en el payload como sustituto de este valor.
 */
export function getVerifiedPeerIdentity(socket: TLSSocket): MvtsIdentity | null {
  if (!socket.authorized) return null;
  const cn: unknown = socket.getPeerCertificate().subject?.CN;
  if (typeof cn !== 'string') return null;
  return isControllerIdentity(cn) || isVehicleIdentity(cn) || isServiceIdentity(cn)
    ? cn
    : null;
}
