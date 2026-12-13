import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Vehiculo } from './vehiculo.entity';
import { CreateVehiculoDto } from './create-vehiculo.dto';
import { UpdateVehiculoDto } from './dto/update-vehiculo.dto';
import { UpdateKilometrajeDto } from './dto/update-kilometraje.dto';
import { formatearPatente } from './validators/patente.validator';
import { Cliente } from '../clientes/cliente.entity';
import { UsuarioJwt } from '../common/decorators/current-user.decorator';

@Injectable()
export class VehiculosService {
    constructor(
        @InjectRepository(Vehiculo)
        private vehiculosRepository: Repository<Vehiculo>,
        @InjectRepository(Cliente)
        private clientesRepository: Repository<Cliente>,
    ) { }

    // Obtener todos los vehículos (con cliente anidado, como espera el frontend).
    // Scoping:
    // - CLIENTE: solo ve los suyos.
    // - ADMINISTRADOR: ve todos.
    // - TALLER / MECANICO / MECANICO_INDEPENDIENTE / RECEPCIONISTA: solo ve los de su taller (tenant).
    async obtenerTodos(user?: UsuarioJwt): Promise<Vehiculo[]> {
        if (user?.role === 'CLIENTE') {
            return await this.vehiculosRepository
                .createQueryBuilder('v')
                .leftJoinAndSelect('v.cliente', 'cliente')
                .where('cliente.usuario_id = :userId', { userId: user.userId })
                .getMany();
        }
        if (user?.role && user.role !== 'ADMINISTRADOR') {
            if (!user.tallerId) {
                return [];
            }
            return await this.vehiculosRepository
                .createQueryBuilder('v')
                .leftJoinAndSelect('v.cliente', 'cliente')
                .where('(v.empresa_id = :tallerId OR cliente.empresa_id = :tallerId)', {
                    tallerId: user.tallerId,
                })
                .getMany();
        }
        return await this.vehiculosRepository.find({ relations: { cliente: true } });
    }

    async obtenerPorId(id: number, user?: UsuarioJwt): Promise<Vehiculo> {
        const vehiculo = await this.vehiculosRepository.findOne({
            where: { id },
            relations: { cliente: true },
        });
        if (!vehiculo) {
            throw new NotFoundException('Vehículo no encontrado.');
        }
        this.verificarPropiedad(vehiculo, user);
        return vehiculo;
    }

    /** CLIENTE solo puede tocar vehículos de su propio perfil; personal de taller solo de su tenant. */
    private verificarPropiedad(vehiculo: Vehiculo, user?: UsuarioJwt): void {
        if (user?.role === 'CLIENTE' && Number(vehiculo.cliente?.usuario_id) !== Number(user.userId)) {
            throw new ForbiddenException('Este vehículo no te pertenece.');
        }
        if (user?.role && user.role !== 'ADMINISTRADOR' && user.role !== 'CLIENTE') {
            const tallerVehiculo = vehiculo.empresa_id ?? vehiculo.cliente?.empresa_id;
            if (!user.tallerId || Number(tallerVehiculo) !== Number(user.tallerId)) {
                throw new ForbiddenException('Este vehículo no pertenece a tu taller.');
            }
        }
    }

    /**
     * Quita del payload los campos de identidad del vehículo (patente, marca,
     * modelo y año): el Cliente no puede modificarlos al editar. El resto de los
     * datos (tipo de uso, estado, documentos, etc.) sí sigue siendo editable.
     * Se usa destructuring porque el DTO declara esos campos como `readonly`
     * (no admite el operador `delete`).
     */
    private excluirIdentidadVehiculo(dto: UpdateVehiculoDto): UpdateVehiculoDto {
        const { patente: _patente, marca: _marca, modelo: _modelo, anio: _anio, ...resto } = dto;
        return resto;
    }

    // Crear un nuevo vehículo
    async crearVehiculo(
        createVehiculoDto: CreateVehiculoDto,
        user?: UsuarioJwt,
    ): Promise<{ mensaje: string; vehiculo: Vehiculo }> {
        // Scoping: un CLIENTE siempre registra vehículos sobre su propio cliente.
        if (user?.role === 'CLIENTE') {
            const clientePropio = await this.clientesRepository.findOne({
                where: { usuario_id: user.userId },
            });
            if (!clientePropio) {
                throw new BadRequestException('Primero debes crear tu perfil de cliente para registrar vehículos.');
            }
            createVehiculoDto = { ...createVehiculoDto, cliente_id: clientePropio.id };
        }

        // Formatear patente a mayúsculas automáticamente
        const patenteFormateada = formatearPatente(createVehiculoDto.patente);

        // 1. Validar que el cliente existe
        const clienteExiste = await this.clientesRepository.findOne({
            where: { id: createVehiculoDto.cliente_id }
        });

        if (!clienteExiste) {
            throw new BadRequestException('El cliente especificado no existe.');
        }

        if (
            user?.role &&
            user.role !== 'ADMINISTRADOR' &&
            user.role !== 'CLIENTE' &&
            clienteExiste.empresa_id &&
            Number(clienteExiste.empresa_id) !== Number(user.tallerId)
        ) {
            throw new ForbiddenException('El cliente especificado no pertenece a tu taller.');
        }

        // 2. Validar que la patente sea única (Regla de negocio RF-03)
        const vehiculoExistente = await this.vehiculosRepository.findOne({
            where: { patente: patenteFormateada }
        });

        if (vehiculoExistente) {
            throw new BadRequestException(`Ya existe un vehículo registrado con la patente: ${patenteFormateada}.`);
        }

        if (createVehiculoDto.kilometraje_actual !== undefined && createVehiculoDto.kilometraje_actual < 0) {
            throw new BadRequestException('El kilometraje no puede ser un valor negativo.');
        }

        // 3. Crear el objeto con los datos del DTO
        const { vencimiento_revision_tecnica, vencimiento_soap, vencimiento_permiso_circulacion, ...restoDto } = createVehiculoDto;
        const empresaId = clienteExiste.empresa_id ?? user?.tallerId ?? undefined;
        const nuevoVehiculo = this.vehiculosRepository.create({
            ...restoDto,
            patente: patenteFormateada,
            empresa_id: empresaId,
            cliente: { id: createVehiculoDto.cliente_id },
            vencimiento_revision_tecnica: this.aFecha(vencimiento_revision_tecnica),
            vencimiento_soap: this.aFecha(vencimiento_soap),
            vencimiento_permiso_circulacion: this.aFecha(vencimiento_permiso_circulacion),
        });

        // 4. Guardar en MySQL
        const vehiculoGuardado = await this.vehiculosRepository.save(nuevoVehiculo);
        return { mensaje: 'El vehículo fue creado exitosamente.', vehiculo: vehiculoGuardado };
    }

    async actualizar(id: number, dto: UpdateVehiculoDto, user?: UsuarioJwt): Promise<{ mensaje: string; vehiculo: Vehiculo }> {
        const vehiculo = await this.obtenerPorId(id, user);

        // Regla de negocio: el Cliente NO puede alterar la identidad del vehículo
        // (patente, marca, modelo ni año). Esos datos los valida/corrige el taller
        // (ADMINISTRADOR); si el editor es CLIENTE simplemente se ignoran.
        // El RUT no aplica acá: no viaja en este DTO (el formulario lo bloquea).
        if (user?.role === 'CLIENTE') {
            dto = this.excluirIdentidadVehiculo(dto);
        }

        if (dto.cliente_id !== undefined) {
            const clienteExiste = await this.clientesRepository.findOne({ where: { id: dto.cliente_id } });
            if (!clienteExiste) {
                throw new BadRequestException('El cliente especificado no existe.');
            }
        }

        let patenteFormateada: string | undefined;
        if (dto.patente !== undefined) {
            patenteFormateada = formatearPatente(dto.patente);
            const existente = await this.vehiculosRepository.findOne({ where: { patente: patenteFormateada } });
            if (existente && existente.id !== id) {
                throw new BadRequestException(`Ya existe un vehículo registrado con la patente: ${patenteFormateada}.`);
            }
        }

        const { vencimiento_revision_tecnica, vencimiento_soap, vencimiento_permiso_circulacion, ...restoUpdate } = dto;
        this.vehiculosRepository.merge(vehiculo, {
            ...restoUpdate,
            ...(patenteFormateada ? { patente: patenteFormateada } : {}),
            ...(dto.cliente_id !== undefined ? { cliente: { id: dto.cliente_id } } : {}),
            ...(dto.vencimiento_revision_tecnica !== undefined
                ? { vencimiento_revision_tecnica: this.aFecha(vencimiento_revision_tecnica) }
                : {}),
            ...(dto.vencimiento_soap !== undefined ? { vencimiento_soap: this.aFecha(vencimiento_soap) } : {}),
            ...(dto.vencimiento_permiso_circulacion !== undefined
                ? { vencimiento_permiso_circulacion: this.aFecha(vencimiento_permiso_circulacion) }
                : {}),
        });
        const vehiculoActualizado = await this.vehiculosRepository.save(vehiculo);
        return { mensaje: 'El vehículo fue actualizado exitosamente.', vehiculo: vehiculoActualizado };
    }

    async eliminar(id: number, user?: UsuarioJwt): Promise<{ mensaje: string }> {
        const vehiculo = await this.obtenerPorId(id, user);
        await this.vehiculosRepository.remove(vehiculo);
        return { mensaje: `Vehículo con ID ${id} eliminado correctamente.` };
    }

    async actualizarKilometraje(id: number, updateDto: UpdateKilometrajeDto, user?: UsuarioJwt): Promise<Vehiculo> {
        const vehiculo = await this.vehiculosRepository.findOne({
            where: { id },
            relations: { cliente: true },
        });

        if (!vehiculo) {
            throw new NotFoundException('Vehículo no encontrado.');
        }
        this.verificarPropiedad(vehiculo, user);

        // Regla de Negocio RF-06: El nuevo kilometraje no puede ser inferior al actual
        if (updateDto.nuevo_kilometraje < vehiculo.kilometraje_actual) {
            throw new BadRequestException(
                `El kilometraje ingresado (${updateDto.nuevo_kilometraje}) no puede ser menor al actual (${vehiculo.kilometraje_actual}).`
            );
        }

        vehiculo.kilometraje_actual = updateDto.nuevo_kilometraje;

        // Al hacer save(), TypeORM actualizará automáticamente la fecha 'updated_at'
        return await this.vehiculosRepository.save(vehiculo);
    }

    private aFecha(valor?: string | null): Date | null {
        if (!valor) return null;
        const fecha = /^\d{4}-\d{2}-\d{2}$/.test(valor) ? new Date(`${valor}T00:00:00`) : new Date(valor);
        return Number.isNaN(fecha.getTime()) ? null : fecha;
    }
}
