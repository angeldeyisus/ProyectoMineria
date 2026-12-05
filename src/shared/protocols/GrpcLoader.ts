import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

export interface MvtsGrpcPackage {
  VehicleDeliveryService: grpc.ServiceClientConstructor & { service: grpc.ServiceDefinition };
  TrafficLightControlService: grpc.ServiceClientConstructor & { service: grpc.ServiceDefinition };
}

let cachedPackage: MvtsGrpcPackage | null = null;

/**
 * Carga y tipa el contrato Protocol Buffers (proto/mvts.proto) para
 * servidores y clientes gRPC sobre HTTP/2.
 */
export function loadMvtsGrpcPackage(): MvtsGrpcPackage {
  if (cachedPackage) {
    return cachedPackage;
  }

  const protoPath = path.resolve(__dirname, '../../../proto/mvts.proto');
  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  });

  const grpcObject = grpc.loadPackageDefinition(packageDefinition) as unknown as {
    mvts: { v1: MvtsGrpcPackage };
  };

  cachedPackage = grpcObject.mvts.v1;
  return cachedPackage;
}
