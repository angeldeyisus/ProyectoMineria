import { TrafficLightColor, TrafficLightControlMode } from '../../../shared/domain/entities/TrafficLight';

export interface ActuatorCommandResult {
  readonly delivered: boolean;
  readonly acknowledged: boolean;
  readonly currentColor: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
  readonly message: string;
}

/**
 * DIP: Puerto que abstrae el envío de comandos hacia el hardware/firmware del Controlador de Semáforo.
 * En producción es implementado por TcpTrafficLightServer (Sockets TCP); en pruebas por un doble en memoria.
 */
export interface ITrafficLightActuatorGateway {
  isControllerConnected(controllerId: string): boolean;
  sendSetStateCommand(
    controllerId: string,
    targetColor: TrafficLightColor,
    controlMode: TrafficLightControlMode,
    requestedBy: string,
    reason: string
  ): Promise<ActuatorCommandResult>;
  sendSetModeCommand(
    controllerId: string,
    controlMode: TrafficLightControlMode,
    requestedBy: string,
    reason: string
  ): Promise<ActuatorCommandResult>;
}
