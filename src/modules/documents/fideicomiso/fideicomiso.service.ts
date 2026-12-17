import { Injectable, NotFoundException, BadRequestException, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../../core/database/prisma/prisma.service.js';
import { CreateFideicomisoDto } from './dto/create-fideicomiso.dto.js';
import { CreateInversionFideicomisoDto } from './dto/create-inversion-fideicomiso.dto.js';
import { UpdateInversionFideicomisoDto } from './dto/update-inversion-fideicomiso.dto.js';
import { CreateAmpliacionInversionDto } from './dto/create-ampliacion-inversion.dto.js';
import { DocumentoGeneralService } from '../documento-general/documento-general.service.js';
import { parseInversionesBuffer, normalizeText, isDateLike } from './helpers/inversiones-parser.helper.js';

@Injectable()
export class FideicomisoService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documentoGeneralService: DocumentoGeneralService,
  ) {}

  async onModuleInit() {
    await this.seedDefaultFideicomiso();
    await this.syncLegacyInversiones();
  }

  /**
   * Sincroniza retroactivamente clientes con ficha madre histórica que tengan montos de inversión
   * en la tabla KYC (inversion) pero que aún no tengan un registro en InversionFideicomiso.
   */
  async syncLegacyInversiones() {
    try {
      const defaultFid = await this.prisma.fideicomiso.findFirst({
        where: { activo: true },
        orderBy: [
          { correoOpCorilDefault: 'desc' },
          { nombre: 'asc' },
        ],
      });
      if (!defaultFid) return;

      const fichasSinInversionFid = await this.prisma.fichaMadre.findMany({
        where: {
          inversionesFideicomiso: { none: {} },
          inversionista: {
            inversion: {
              montoInicial: { not: null, gt: 0 },
            },
          },
        },
        include: {
          inversionista: {
            include: { inversion: true },
          },
        },
      });

      for (const fm of fichasSinInversionFid) {
        const invKyc = fm.inversionista?.inversion;
        if (!invKyc || !invKyc.montoInicial) continue;

        const invFid = await this.prisma.inversionFideicomiso.create({
          data: {
            fichaMadreId: fm.id,
            fideicomisoId: defaultFid.id,
            moneda: invKyc.moneda || defaultFid.monedaDefault || 'USD',
            monto: invKyc.montoInicial,
            montoLetras: invKyc.montoInicialLetras,
            tasaInteres: defaultFid.tasaInteresDefault || '10 %',
            plazoEmision: defaultFid.plazoEmisionDefault || 'Hasta de 24 meses. Base ACT/360.',
            serieEmision: 'Primera',
            cantidadValores: 'Uno (01)',
            vigenciaInstruccion: 'Seis (06) días hábiles',
            bancoDestino: defaultFid.bancoNombre,
            numeroCuentaDestino: defaultFid.numeroCuenta,
            cuentaCciDestino: defaultFid.cuentaCci,
            titularCuentaDestino: defaultFid.titularCuenta,
            correoOpCoril: defaultFid.correoOpCorilDefault || 'operacionesst@grupocoril.com',
            correoOpCorfid: defaultFid.correoOpCorfidDefault || 'operacionescorfid@corfid.com.pe',
            estado: 'PENDIENTE',
          },
        });

        // Vincular formatos 05, 06, 07 huérfanos de esta ficha madre
        await this.prisma.documentoGeneral.updateMany({
          where: {
            fichaMadreId: fm.id,
            inversionFideicomisoId: null,
            documentoPlantilla: {
              archivo: {
                in: [
                  '05_carta_solicitud_participacion.hbs',
                  '06_instruccion_inversion.hbs',
                  '07_declaracion_inversion.hbs',
                ],
              },
            },
          },
          data: {
            inversionFideicomisoId: invFid.id,
          },
        });
      }
    } catch (err) {
      console.warn('Error en syncLegacyInversiones:', err);
    }
  }

  /**
   * Asegura que exista al menos el Fideicomiso oficial por defecto (AWM LIBRE 2).
   */
  async seedDefaultFideicomiso() {
    try {
      const existe = await this.prisma.fideicomiso.findFirst({
        where: { nombre: 'AWM LIBRE 2' },
      });
      if (!existe) {
        await this.prisma.fideicomiso.create({
          data: {
            nombre: 'AWM LIBRE 2',
            fideicomitente: 'AFINITIVE S.A.C.',
            emisorFiduciario: 'Grupo Coril Sociedad Titulizadora S.A.',
            patrimonioNombreLargo:
              'Patrimonio en Fideicomiso AFINITIVE – D. Leg. N° 861, No Inscrito en la SMV, Dirigido a Inversionistas Institucionales.',
            denominacionValores: 'BONOS DE TITULIZACIÓN – PF AFINITIVE',
            tipoValor: 'Bonos de Titulización',
            monedaDefault: 'USD',
            tasaInteresDefault: '10 %',
            plazoEmisionDefault: 'Hasta de 24 meses. Base ACT/360.',
            notario: 'Notario Público de Lima Dr. Eduardo Laos de Lama',
            ruc: '20609876543',
            titularCuenta:
              'Patrimonio en Fideicomiso PF AFINITIVE -D. LEG. N° 861, Titulo XI, No Inscrito en la SMV, Dirigido a Inversionistas Institucionales.',
            bancoNombre: 'Banco de Crédito del Perú (BCP)',
            numeroCuenta: '193-98765432-1-90',
            cuentaCci: '002-193-009876543210-90',
            activo: true,
          },
        });
      }
    } catch (err) {
      console.warn('Error en seedDefaultFideicomiso:', err);
    }
  }

  // --- Catálogo de Fideicomisos ---
  async findAllFideicomisos() {
    return this.prisma.fideicomiso.findMany({
      where: { activo: true },
      include: {
        _count: {
          select: {
            inversiones: {
              where: { estado: { not: 'CANCELADO' } },
            },
          },
        },
      },
      orderBy: { nombre: 'asc' },
    });
  }

  async findOneFideicomiso(id: string) {
    return this.prisma.fideicomiso.findUniqueOrThrow({
      where: { id },
      include: {
        _count: {
          select: {
            inversiones: {
              where: { estado: { not: 'CANCELADO' } },
            },
          },
        },
      },
    });
  }

  async findInversionistasByFideicomiso(fideicomisoId: string) {
    const fideicomiso = await this.prisma.fideicomiso.findUnique({
      where: { id: fideicomisoId },
      select: {
        id: true,
        nombre: true,
        patrimonioNombreLargo: true,
        emisorFiduciario: true,
        monedaDefault: true,
        tasaInteresDefault: true,
      },
    });

    if (!fideicomiso) {
      throw new NotFoundException('Fideicomiso no encontrado.');
    }

    const inversiones = await this.prisma.inversionFideicomiso.findMany({
      where: {
        fideicomisoId,
        estado: { not: 'CANCELADO' },
      },
      include: {
        fichaMadre: {
          select: {
            id: true,
            codigo: true,
            estado: true,
            cliente: {
              select: {
                id: true,
                persona: {
                  select: {
                    nombres: true,
                    apellidos: true,
                    tipoDocumento: true,
                    numeroDocumento: true,
                    correo: true,
                    telefono: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ monto: 'desc' }, { createdAt: 'desc' }],
    });

    let totalUSD = 0;
    let totalPEN = 0;
    const clientesUnicos = new Set<string>();

    const lista = inversiones.map((inv) => {
      const montoNum = Number(inv.monto || 0);
      const isPen = String(inv.moneda || '').toUpperCase() === 'PEN';
      if (isPen) totalPEN += montoNum;
      else totalUSD += montoNum;

      const persona = inv.fichaMadre?.cliente?.persona;
      const clienteId = inv.fichaMadre?.cliente?.id || inv.fichaMadreId;
      clientesUnicos.add(clienteId);

      const nombreCompleto = [persona?.nombres, persona?.apellidos]
        .filter(Boolean)
        .join(' ')
        .trim();

      return {
        inversionId: inv.id,
        fichaMadreId: inv.fichaMadreId,
        codigoExpediente: inv.fichaMadre?.codigo || 'S/C',
        estadoExpediente: inv.fichaMadre?.estado || 'PENDIENTE',
        nombreCompleto: nombreCompleto || 'Inversionista sin nombre',
        nombres: persona?.nombres || '',
        apellidos: persona?.apellidos || '',
        tipoDocumento: persona?.tipoDocumento || 'DNI',
        numeroDocumento: persona?.numeroDocumento || '—',
        correo: persona?.correo || '',
        monto: Math.round(montoNum * 100) / 100,
        moneda: isPen ? 'PEN' : 'USD',
        tasaInteres: inv.tasaInteres || fideicomiso.tasaInteresDefault || '10 %',
        vencimiento: inv.vencimiento || '',
        estadoInversion: inv.estado,
      };
    });

    return {
      fideicomiso,
      resumen: {
        totalInversionistas: clientesUnicos.size,
        totalInversiones: lista.length,
        totalUSD: Math.round(totalUSD * 100) / 100,
        totalPEN: Math.round(totalPEN * 100) / 100,
      },
      inversionistas: lista,
    };
  }

  async createFideicomiso(dto: CreateFideicomisoDto) {
    return this.prisma.fideicomiso.create({ data: dto });
  }

  async updateFideicomiso(id: string, dto: Partial<CreateFideicomisoDto>) {
    return this.prisma.fideicomiso.update({ where: { id }, data: dto });
  }

  async removeFideicomiso(id: string) {
    const invCount = await this.prisma.inversionFideicomiso.count({ where: { fideicomisoId: id } });
    if (invCount > 0) {
      return this.prisma.fideicomiso.update({
        where: { id },
        data: { activo: false },
      });
    }
    return this.prisma.fideicomiso.delete({ where: { id } });
  }

  // --- Inversiones en Fideicomisos por Expediente ---
  async findInversionesByFichaMadre(fichaMadreId: string) {
    return this.prisma.inversionFideicomiso.findMany({
      where: { fichaMadreId },
      include: {
        fideicomiso: true,
        ampliaciones: {
          orderBy: { numeroVersion: 'asc' },
          include: {
            documentos: {
              include: {
                documentoPlantilla: true,
                firmas: true,
              },
            },
          },
        },
        documentos: {
          include: {
            documentoPlantilla: true,
            firmas: true,
            ampliacionInversion: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async findOneInversion(id: string) {
    return this.prisma.inversionFideicomiso.findUniqueOrThrow({
      where: { id },
      include: {
        fideicomiso: true,
        ampliaciones: {
          orderBy: { numeroVersion: 'asc' },
          include: {
            documentos: {
              include: {
                documentoPlantilla: true,
                firmas: true,
              },
            },
          },
        },
        documentos: {
          include: {
            documentoPlantilla: true,
            firmas: true,
            ampliacionInversion: true,
          },
        },
        fichaMadre: {
          include: {
            cliente: { include: { persona: true } },
          },
        },
      },
    });
  }

  /**
   * Asocia una nueva inversión en un Fideicomiso al expediente y genera automáticamente sus 3 formatos (05, 06, 07).
   */
  async asociarInversion(dto: CreateInversionFideicomisoDto) {
    // 1. Validar Ficha Madre y Fideicomiso
    await this.prisma.fichaMadre.findUniqueOrThrow({
      where: { id: dto.fichaMadreId },
    });

    const fideicomiso = await this.prisma.fideicomiso.findUniqueOrThrow({
      where: { id: dto.fideicomisoId },
    });

    // 2. Crear Inversión en Fideicomiso
    const invFid = await this.prisma.inversionFideicomiso.create({
      data: {
        fichaMadreId: dto.fichaMadreId,
        fideicomisoId: dto.fideicomisoId,
        moneda: dto.moneda || fideicomiso.monedaDefault || 'USD',
        monto: dto.monto,
        montoLetras: dto.montoLetras,
        tasaInteres: dto.tasaInteres || fideicomiso.tasaInteresDefault || '10 %',
        plazoEmision: dto.plazoEmision || fideicomiso.plazoEmisionDefault || 'Hasta de 24 meses. Base ACT/360.',
        serieEmision: dto.serieEmision || 'Primera',
        cantidadValores: dto.cantidadValores || 'Uno (01)',
        vigenciaInstruccion: dto.vigenciaInstruccion || 'Seis (06) días hábiles',
        tipoValor: dto.tipoValor || fideicomiso.tipoValor || '',
        bancoDestino: dto.bancoDestino || fideicomiso.bancoNombre,
        numeroCuentaDestino: dto.numeroCuentaDestino || fideicomiso.numeroCuenta,
        cuentaCciDestino: dto.cuentaCciDestino || fideicomiso.cuentaCci,
        titularCuentaDestino: dto.titularCuentaDestino || fideicomiso.titularCuenta,
        representanteNombre: dto.representanteNombre || fideicomiso.representanteLegal || '',
        representanteDni: dto.representanteDni || fideicomiso.representanteLegalDni || '',
        vencimiento: dto.vencimiento,
        correoOpCoril: dto.correoOpCoril || fideicomiso.correoOpCorilDefault,
        correoOpCorfid: dto.correoOpCorfid || fideicomiso.correoOpCorfidDefault,
        enlaceCronograma: dto.enlaceCronograma,
        observaciones: dto.observaciones,
      },
      include: { fideicomiso: true },
    });

    // 3. Generar automáticamente los 3 formatos operativos (05, 06, 07) vinculados a esta inversión
    const plantillasOperativas = await this.prisma.documentoPlantilla.findMany({
      where: {
        archivo: {
          in: [
            '05_carta_solicitud_participacion.hbs',
            '06_instruccion_inversion.hbs',
            '07_declaracion_inversion.hbs',
          ],
        },
      },
    });

    for (const plantilla of plantillasOperativas) {
      const docGen = await this.prisma.documentoGeneral.create({
        data: {
          fichaMadreId: dto.fichaMadreId,
          documentoPlantillaId: plantilla.id,
          inversionFideicomisoId: invFid.id,
          nombreArchivo: `${plantilla.nombre} - ${fideicomiso.nombre}`,
          rutaArchivo: `/hbs/${plantilla.archivo}`,
          estado: 'PENDIENTE_FIRMA',
        },
        include: { documentoPlantilla: true },
      });

      await this.prisma.firma.create({
        data: {
          documentoGeneralId: docGen.id,
          tipo: 'ELECTRONICA',
          estado: 'PENDIENTE',
        },
      });
    }

    return this.findOneInversion(invFid.id);
  }

  async updateInversion(id: string, dto: UpdateInversionFideicomisoDto) {
    const dataToUpdate: any = {};
    if (dto.moneda !== undefined) dataToUpdate.moneda = dto.moneda;
    if (dto.monto !== undefined) dataToUpdate.monto = dto.monto;
    if (dto.montoLetras !== undefined) dataToUpdate.montoLetras = dto.montoLetras;
    if (dto.tasaInteres !== undefined) dataToUpdate.tasaInteres = dto.tasaInteres;
    if (dto.plazoEmision !== undefined) dataToUpdate.plazoEmision = dto.plazoEmision;
    if (dto.serieEmision !== undefined) dataToUpdate.serieEmision = dto.serieEmision;
    if (dto.cantidadValores !== undefined) dataToUpdate.cantidadValores = dto.cantidadValores;
    if (dto.vigenciaInstruccion !== undefined) dataToUpdate.vigenciaInstruccion = dto.vigenciaInstruccion;
    if (dto.tipoValor !== undefined) dataToUpdate.tipoValor = dto.tipoValor;
    if (dto.bancoDestino !== undefined) dataToUpdate.bancoDestino = dto.bancoDestino;
    if (dto.numeroCuentaDestino !== undefined) dataToUpdate.numeroCuentaDestino = dto.numeroCuentaDestino;
    if (dto.cuentaCciDestino !== undefined) dataToUpdate.cuentaCciDestino = dto.cuentaCciDestino;
    if (dto.titularCuentaDestino !== undefined) dataToUpdate.titularCuentaDestino = dto.titularCuentaDestino;
    if (dto.representanteNombre !== undefined) dataToUpdate.representanteNombre = dto.representanteNombre;
    if (dto.representanteDni !== undefined) dataToUpdate.representanteDni = dto.representanteDni;
    if (dto.vencimiento !== undefined) dataToUpdate.vencimiento = dto.vencimiento;
    if (dto.correoOpCoril !== undefined) dataToUpdate.correoOpCoril = dto.correoOpCoril;
    if (dto.correoOpCorfid !== undefined) dataToUpdate.correoOpCorfid = dto.correoOpCorfid;
    if (dto.enlaceCronograma !== undefined) dataToUpdate.enlaceCronograma = dto.enlaceCronograma;
    if (dto.observaciones !== undefined) dataToUpdate.observaciones = dto.observaciones;

    return this.prisma.inversionFideicomiso.update({
      where: { id },
      data: dataToUpdate,
      include: {
        fideicomiso: true,
        documentos: { include: { documentoPlantilla: true, firmas: true } },
      },
    });
  }

  async removeInversion(id: string) {
    const inv = await this.prisma.inversionFideicomiso.findUniqueOrThrow({
      where: { id },
      include: { documentos: true },
    });

    for (const doc of inv.documentos) {
      await this.prisma.firma.deleteMany({ where: { documentoGeneralId: doc.id } });
      await this.prisma.documentoGeneral.delete({ where: { id: doc.id } });
    }

    return this.prisma.inversionFideicomiso.delete({ where: { id } });
  }

  async crearAmpliacionInversion(inversionId: string, dto: CreateAmpliacionInversionDto) {
    const inv = await this.prisma.inversionFideicomiso.findUniqueOrThrow({
      where: { id: inversionId },
      include: {
        fideicomiso: true,
        ampliaciones: true,
      },
    });

    if (dto.montoAmpliacion <= 0) {
      throw new BadRequestException('El monto de la ampliación debe ser mayor a cero.');
    }

    const versionActual =
      inv.ampliaciones.length > 0
        ? Math.max(...inv.ampliaciones.map((a) => a.numeroVersion)) + 1
        : 2;

    const montoAnterior = Number(inv.monto);
    const montoAmpliacion = Number(dto.montoAmpliacion);
    const montoNuevoTotal = montoAnterior + montoAmpliacion;

    // Buscar o registrar la plantilla oficial de ampliación
    let plantillaAmpliacion = await this.prisma.documentoPlantilla.findFirst({
      where: { archivo: '05_carta_solicitud_ampliacion.hbs' },
    });

    if (!plantillaAmpliacion) {
      plantillaAmpliacion = await this.prisma.documentoPlantilla.create({
        data: {
          nombre: 'Carta de Solicitud de Ampliación de Inversionista',
          descripcion: 'Carta de solicitud de ampliación de inversión en fideicomiso',
          archivo: '05_carta_solicitud_ampliacion.hbs',
          formato: 'HTML',
          activo: true,
        },
      });
    }

    // Ejecutar creación de ampliación y documento dentro de una transacción
    await this.prisma.$transaction(async (tx) => {
      // 1. Crear registro histórico de la ampliación
      const ampliacion = await tx.ampliacionInversion.create({
        data: {
          inversionFideicomisoId: inv.id,
          numeroVersion: versionActual,
          montoAnterior: montoAnterior,
          montoAmpliacion: montoAmpliacion,
          montoNuevoTotal: montoNuevoTotal,
          montoAmpliacionLetras: dto.montoAmpliacionLetras,
          montoNuevoTotalLetras: dto.montoNuevoTotalLetras,
          observaciones: dto.observaciones,
          estado: 'PENDIENTE',
        },
      });

      // 2. Crear DocumentoGeneral de la carta de ampliación para firma
      const docGen = await tx.documentoGeneral.create({
        data: {
          fichaMadreId: inv.fichaMadreId,
          documentoPlantillaId: plantillaAmpliacion.id,
          inversionFideicomisoId: inv.id,
          ampliacionInversionId: ampliacion.id,
          version: versionActual,
          nombreArchivo: `Carta de Solicitud de Ampliación (v${versionActual}) - ${inv.fideicomiso.nombre}`,
          rutaArchivo: `/hbs/${plantillaAmpliacion.archivo}`,
          estado: 'PENDIENTE_FIRMA',
        },
      });

      // 3. Crear Firma electrónica pendiente
      await tx.firma.create({
        data: {
          documentoGeneralId: docGen.id,
          tipo: 'ELECTRONICA',
          estado: 'PENDIENTE',
        },
      });

      // 4. Actualizar el saldo consolidado de la inversión
      await tx.inversionFideicomiso.update({
        where: { id: inv.id },
        data: {
          monto: montoNuevoTotal,
          montoLetras: dto.montoNuevoTotalLetras || inv.montoLetras,
        },
      });

      return ampliacion;
    });

    return this.findOneInversion(inv.id);
  }

  async getPdfPackFideicomiso(inversionFideicomisoId: string): Promise<Buffer> {
    return this.documentoGeneralService.generatePdfPackFideicomiso(inversionFideicomisoId);
  }

  /**
   * Resumen y listado completo de inversiones para la Vista del Cliente / Portal del Inversionista
   */
  async getPortalResumen(clienteOrPersonaId: string) {
    // 1. Buscar cliente por id o personaId
    const cliente = await this.prisma.cliente.findFirst({
      where: {
        OR: [
          { id: clienteOrPersonaId },
          { personaId: clienteOrPersonaId },
        ],
      },
      include: {
        persona: true,
        fichaMadre: {
          include: {
            documentos: {
              include: {
                documentoPlantilla: true,
                firmas: true,
              },
              orderBy: { createdAt: 'asc' },
            },
          },
        },
      },
    });

    if (!cliente) {
      throw new NotFoundException('Cliente no encontrado en el sistema.');
    }

    if (!cliente.fichaMadre) {
      return {
        cliente: {
          id: cliente.id,
          nombres: cliente.persona.nombres,
          apellidos: cliente.persona.apellidos,
          numeroDocumento: cliente.persona.numeroDocumento,
          tipoDocumento: cliente.persona.tipoDocumento,
          correo: cliente.persona.correo,
          telefono: cliente.persona.telefono,
        },
        fichaMadreId: null,
        codigoExpediente: null,
        estadoExpediente: 'PENDIENTE',
        totalInvertidoUSD: 0,
        totalInvertidoPEN: 0,
        totalInversiones: 0,
        tasaPromedio: '0 %',
        inversiones: [],
        documentosGenerales: [],
      };
    }

    // 2. Obtener inversiones en fideicomisos
    let inversiones = await this.prisma.inversionFideicomiso.findMany({
      where: { fichaMadreId: cliente.fichaMadre.id },
      include: {
        fideicomiso: true,
        documentos: {
          include: {
            documentoPlantilla: true,
            firmas: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    if (inversiones.length === 0) {
      await this.syncLegacyInversiones();
      inversiones = await this.prisma.inversionFideicomiso.findMany({
        where: { fichaMadreId: cliente.fichaMadre.id },
        include: {
          fideicomiso: true,
          documentos: {
            include: {
              documentoPlantilla: true,
              firmas: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      });
    }

    // 3. Calcular métricas
    let totalUSD = 0;
    let totalPEN = 0;
    let sumaTasas = 0;
    let countTasas = 0;

    for (const inv of inversiones) {
      const montoNum = Number(inv.monto || 0);
      if (inv.moneda === 'PEN') {
        totalPEN += montoNum;
      } else {
        totalUSD += montoNum;
      }

      if (inv.tasaInteres) {
        const match = inv.tasaInteres.match(/([\d.]+)/);
        if (match) {
          sumaTasas += parseFloat(match[1]);
          countTasas++;
        }
      }
    }

    const tasaPromedioStr = countTasas > 0 ? `${(sumaTasas / countTasas).toFixed(2)} %` : '10 %';

    return {
      cliente: {
        id: cliente.id,
        nombres: cliente.persona.nombres,
        apellidos: cliente.persona.apellidos,
        numeroDocumento: cliente.persona.numeroDocumento,
        tipoDocumento: cliente.persona.tipoDocumento,
        correo: cliente.persona.correo,
        telefono: cliente.persona.telefono,
      },
      fichaMadreId: cliente.fichaMadre.id,
      codigoExpediente: cliente.fichaMadre.codigo,
      estadoExpediente: cliente.fichaMadre.estado,
      totalInvertidoUSD: totalUSD,
      totalInvertidoPEN: totalPEN,
      totalInversiones: inversiones.length,
      tasaPromedio: tasaPromedioStr,
      inversiones: inversiones.map((inv) => ({
        id: inv.id,
        fideicomisoId: inv.fideicomisoId,
        fideicomisoNombre: inv.fideicomiso.nombre,
        patrimonioNombreLargo: inv.fideicomiso.patrimonioNombreLargo,
        emisorFiduciario: inv.fideicomiso.emisorFiduciario,
        moneda: inv.moneda,
        monto: Number(inv.monto),
        montoLetras: inv.montoLetras,
        tasaInteres: inv.tasaInteres || '10 %',
        plazoEmision: inv.plazoEmision || 'Hasta 24 meses',
        vencimiento: inv.vencimiento || 'Al vencimiento del fideicomiso',
        correoOpCoril: inv.correoOpCoril || 'operaciones@grupocoril.com',
        correoOpCorfid: inv.correoOpCorfid || 'operaciones@corfid.com.pe',
        enlaceCronograma: inv.enlaceCronograma || '',
        bancoDestino: inv.bancoDestino,
        numeroCuentaDestino: inv.numeroCuentaDestino,
        cuentaCciDestino: inv.cuentaCciDestino,
        titularCuentaDestino: inv.titularCuentaDestino,
        estado: inv.estado,
        documentos: inv.documentos.map((d) => ({
          id: d.id,
          nombreArchivo: d.nombreArchivo,
          estado: d.estado,
          rutaArchivo: d.rutaArchivo,
          esFirmado: d.estado === 'FIRMADO' || d.firmas.some((f) => f.estado === 'FIRMADO'),
        })),
        createdAt: inv.createdAt,
      })),
      documentosGenerales: cliente.fichaMadre.documentos.map((d) => ({
        id: d.id,
        nombreArchivo: d.nombreArchivo,
        estado: d.estado,
        rutaArchivo: d.rutaArchivo,
        inversionFideicomisoId: d.inversionFideicomisoId,
        esFirmado: d.estado === 'FIRMADO' || d.firmas.some((f) => f.estado === 'FIRMADO'),
      })),
    };
  }

  /**
   * Helper unificado para buscar cliente coincidente por DNI/RUC o nombres/apellidos
   */
  private findMatchedCliente(inversionistaRaw: string, clientes: any[]) {
    const invNorm = normalizeText(inversionistaRaw);
    if (!invNorm) return null;

    const docDigits = inversionistaRaw.replace(/\D/g, '');
    if (docDigits.length >= 8) {
      const byDoc = clientes.find((c) => c.persona?.numeroDocumento?.includes(docDigits));
      if (byDoc) return byDoc;
    }

    return clientes.find((c) => {
      const pNom = normalizeText(`${c.persona?.nombres} ${c.persona?.apellidos}`);
      const pApe = normalizeText(`${c.persona?.apellidos} ${c.persona?.nombres}`);
      if (pNom === invNorm || pApe === invNorm) return true;

      const tokensInput = invNorm.split(' ').filter((t: string) => t.length > 2);
      const tokensPersona = pNom.split(' ').filter((t: string) => t.length > 2);

      if (tokensInput.length >= 2 && tokensPersona.length >= 2) {
        const matchesCount = tokensInput.filter((t: string) => tokensPersona.includes(t)).length;
        if (matchesCount >= Math.min(tokensInput.length, tokensPersona.length) - 1 && matchesCount >= 2) {
          return true;
        }
      }
      return false;
    });
  }

  /**
   * FASE 1: Validación y Simulación previa (Dry-Run / No modifica la base de datos)
   * Analiza todas las filas, verifica existencia en catálogo y consistencia de datos.
   */
  async validarInversionesMasivas(fileBuffer: Buffer, fileName: string) {
    const rawRows = await parseInversionesBuffer(fileBuffer, fileName);
    if (rawRows.length === 0) {
      throw new BadRequestException('El archivo no contiene filas válidas de inversiones.');
    }

    const clientes = await this.prisma.cliente.findMany({
      include: {
        persona: true,
        fichaMadre: true,
      },
    });

    const fideicomisos = await this.prisma.fideicomiso.findMany();
    const fideicomisoMap = new Map<string, any>();
    fideicomisos.forEach((f) => {
      fideicomisoMap.set(normalizeText(f.nombre), f);
    });

    const filasValidas: Array<{
      fila: number;
      numero?: string;
      inversionistaRaw: string;
      clienteId: string;
      clienteNombre: string;
      fideicomisoId: string;
      fideicomisoNombre: string;
      monto: number;
      moneda: string;
      tasa: string;
      vencimiento: string;
      correoOpCoril?: string;
      correoOpCorfid?: string;
      enlaceCronograma?: string;
    }> = [];

    const inconsistencias: Array<{
      fila: number;
      inversionista: string;
      campo: 'cliente' | 'fideicomiso' | 'monto' | 'tasa' | 'formato';
      motivo: string;
      valorDetectado?: string;
    }> = [];

    const fideicomisosFaltantesSet = new Set<string>();

    for (const row of rawRows) {
      const invNorm = normalizeText(row.inversionistaRaw);
      if (!invNorm) {
        inconsistencias.push({
          fila: row.fila,
          inversionista: '(Vacío)',
          campo: 'cliente',
          motivo: 'Nombre del inversionista no especificado en la fila.',
        });
        continue;
      }

      // 1. Validar Cliente
      const matchedCliente = this.findMatchedCliente(row.inversionistaRaw, clientes);
      if (!matchedCliente) {
        inconsistencias.push({
          fila: row.fila,
          inversionista: row.inversionistaRaw,
          campo: 'cliente',
          motivo: `El cliente "${row.inversionistaRaw}" no está registrado en el sistema. Debe registrarse primero como cliente.`,
          valorDetectado: row.inversionistaRaw,
        });
        continue;
      }

      // 2. Validar Fideicomiso (ESTRICTO - NO AUTO-CREACIÓN)
      const fidNameNorm = normalizeText(row.fideicomisoRaw);
      if (!fidNameNorm) {
        inconsistencias.push({
          fila: row.fila,
          inversionista: `${matchedCliente.persona?.nombres} ${matchedCliente.persona?.apellidos}`,
          campo: 'fideicomiso',
          motivo: 'No se especificó el nombre del Fideicomiso en el archivo.',
          valorDetectado: '(Vacío)',
        });
        continue;
      }

      const fid = fideicomisoMap.get(fidNameNorm);
      if (!fid) {
        fideicomisosFaltantesSet.add(row.fideicomisoRaw.trim());
        inconsistencias.push({
          fila: row.fila,
          inversionista: `${matchedCliente.persona?.nombres} ${matchedCliente.persona?.apellidos}`,
          campo: 'fideicomiso',
          motivo: `El fideicomiso "${row.fideicomisoRaw.trim()}" no existe en el Catálogo Oficial. El administrador debe crearlo previamente en el Catálogo de Fideicomisos.`,
          valorDetectado: row.fideicomisoRaw.trim(),
        });
        continue;
      }

      // 3. Validar Monto
      if (row.montoNumerico <= 0) {
        inconsistencias.push({
          fila: row.fila,
          inversionista: `${matchedCliente.persona?.nombres} ${matchedCliente.persona?.apellidos}`,
          campo: 'monto',
          motivo: `Monto inválido o no reconocido (${row.montoRaw || '0'}). Debe ser un número mayor a 0.`,
          valorDetectado: row.montoRaw,
        });
        continue;
      }

      // 4. Validar Tasa (no puede ser fecha)
      if (isDateLike(row.tasaAnualRaw)) {
        inconsistencias.push({
          fila: row.fila,
          inversionista: `${matchedCliente.persona?.nombres} ${matchedCliente.persona?.apellidos}`,
          campo: 'tasa',
          motivo: `La tasa detectada ("${row.tasaAnualRaw}") tiene formato de fecha en vez de porcentaje.`,
          valorDetectado: row.tasaAnualRaw,
        });
        continue;
      }

      filasValidas.push({
        fila: row.fila,
        numero: row.numero,
        inversionistaRaw: row.inversionistaRaw,
        clienteId: matchedCliente.id,
        clienteNombre: `${matchedCliente.persona?.nombres} ${matchedCliente.persona?.apellidos}`,
        fideicomisoId: fid.id,
        fideicomisoNombre: fid.nombre,
        monto: row.montoNumerico,
        moneda: row.moneda,
        tasa: row.tasaAnualRaw || fid.tasaInteresDefault || '10 %',
        vencimiento: row.vencimientoRaw || '',
        correoOpCoril: row.correoOpCoril || fid.correoOpCorilDefault || undefined,
        correoOpCorfid: row.correoOpCorfid || fid.correoOpCorfidDefault || undefined,
        enlaceCronograma: row.enlaceCronograma || undefined,
      });
    }

    return {
      totalFilas: rawRows.length,
      totalValidas: filasValidas.length,
      totalInconsistencias: inconsistencias.length,
      puedeProceder: filasValidas.length > 0 && fideicomisosFaltantesSet.size === 0,
      fideicomisosFaltantes: Array.from(fideicomisosFaltantesSet),
      filasValidas,
      inconsistencias,
    };
  }

  /**
   * FASE 2: Confirmación y Persistencia Real de Inversiones Verificadas
   */
  async confirmarInversionesMasivas(
    filasValidas: Array<{
      fila: number;
      clienteId: string;
      fideicomisoId: string;
      monto: number;
      moneda: string;
      tasa: string;
      vencimiento: string;
      correoOpCoril?: string;
      correoOpCorfid?: string;
      enlaceCronograma?: string;
    }>,
  ) {
    if (!Array.isArray(filasValidas) || filasValidas.length === 0) {
      throw new BadRequestException('No se han enviado filas válidas para confirmar e importar.');
    }

    const defaultEmpleado = await this.prisma.empleado.findFirst({
      where: { activo: true },
    });

    const exitosos: Array<any> = [];
    const errores: Array<any> = [];

    for (const row of filasValidas) {
      try {
        const cliente = await this.prisma.cliente.findUnique({
          where: { id: row.clienteId },
          include: { persona: true, fichaMadre: true },
        });

        if (!cliente) {
          errores.push({ fila: row.fila, motivo: `Cliente con ID ${row.clienteId} no encontrado.` });
          continue;
        }

        const fid = await this.prisma.fideicomiso.findUnique({
          where: { id: row.fideicomisoId },
        });

        if (!fid) {
          errores.push({ fila: row.fila, motivo: `Fideicomiso con ID ${row.fideicomisoId} no existe en el catálogo.` });
          continue;
        }

        // Asegurar FichaMadre
        let fichaMadreId = cliente.fichaMadre?.id;
        if (!fichaMadreId) {
          if (!defaultEmpleado) {
            throw new BadRequestException('No hay asesores/empleados registrados para crear el expediente.');
          }
          const year = new Date().getFullYear();
          const count = await this.prisma.fichaMadre.count();
          const codigo = `FM-${year}-${String(count + 1).padStart(6, '0')}`;
          const nuevaFicha = await this.prisma.fichaMadre.create({
            data: {
              codigo,
              clienteId: cliente.id,
              empleadoId: defaultEmpleado.id,
              estado: 'PENDIENTE',
            },
          });
          fichaMadreId = nuevaFicha.id;
        }

        const existente = await this.prisma.inversionFideicomiso.findFirst({
          where: {
            fichaMadreId,
            fideicomisoId: fid.id,
          },
        });

        if (existente) {
          await this.updateInversion(existente.id, {
            monto: row.monto > 0 ? row.monto : Number(existente.monto),
            moneda: row.moneda,
            tasaInteres: row.tasa || existente.tasaInteres || '10 %',
            vencimiento: row.vencimiento || existente.vencimiento || undefined,
            correoOpCoril: row.correoOpCoril || existente.correoOpCoril || undefined,
            correoOpCorfid: row.correoOpCorfid || existente.correoOpCorfid || undefined,
            enlaceCronograma: row.enlaceCronograma || existente.enlaceCronograma || undefined,
          });

          exitosos.push({
            fila: row.fila,
            inversionista: `${cliente.persona.nombres} ${cliente.persona.apellidos}`,
            fideicomiso: fid.nombre,
            monto: row.monto,
            moneda: row.moneda,
            tasa: row.tasa,
            vencimiento: row.vencimiento,
            accion: 'ACTUALIZADO',
          });
        } else {
          await this.asociarInversion({
            fichaMadreId,
            fideicomisoId: fid.id,
            monto: row.monto,
            moneda: row.moneda,
            tasaInteres: row.tasa || fid.tasaInteresDefault || '10 %',
            vencimiento: row.vencimiento,
            correoOpCoril: row.correoOpCoril || fid.correoOpCorilDefault || 'operaciones@grupocoril.com',
            correoOpCorfid: row.correoOpCorfid || fid.correoOpCorfidDefault || 'operaciones@corfid.com.pe',
            enlaceCronograma: row.enlaceCronograma,
          });

          exitosos.push({
            fila: row.fila,
            inversionista: `${cliente.persona.nombres} ${cliente.persona.apellidos}`,
            fideicomiso: fid.nombre,
            monto: row.monto,
            moneda: row.moneda,
            tasa: row.tasa,
            vencimiento: row.vencimiento,
            accion: 'CREADO',
          });
        }
      } catch (err: any) {
        errores.push({
          fila: row.fila,
          motivo: err.message || 'Error al persistir inversión',
        });
      }
    }

    return {
      totalFilas: filasValidas.length,
      totalExitosos: exitosos.length,
      totalErrores: errores.length,
      exitosos,
      errores,
    };
  }

  /**
   * Carga e importación masiva directa (con validación estricta y sin auto-crear fideicomisos)
   */
  async importarInversionesMasivas(fileBuffer: Buffer, fileName: string) {
    const rawRows = await parseInversionesBuffer(fileBuffer, fileName);
    if (rawRows.length === 0) {
      throw new BadRequestException('El archivo no contiene filas válidas de inversiones.');
    }

    const clientes = await this.prisma.cliente.findMany({
      include: {
        persona: true,
        fichaMadre: true,
      },
    });

    const fideicomisos = await this.prisma.fideicomiso.findMany();
    const fideicomisoMap = new Map<string, any>();
    fideicomisos.forEach((f) => {
      fideicomisoMap.set(normalizeText(f.nombre), f);
    });

    const defaultEmpleado = await this.prisma.empleado.findFirst({
      where: { activo: true },
    });

    const exitosos: Array<any> = [];
    const errores: Array<any> = [];

    for (const row of rawRows) {
      try {
        const invNorm = normalizeText(row.inversionistaRaw);
        if (!invNorm) {
          errores.push({ fila: row.fila, inversionista: '(Vacío)', motivo: 'Nombre del inversionista vacío' });
          continue;
        }

        const matchedCliente = this.findMatchedCliente(row.inversionistaRaw, clientes);
        if (!matchedCliente) {
          errores.push({
            fila: row.fila,
            inversionista: row.inversionistaRaw,
            motivo: `No se encontró cliente registrado en el sistema que coincida con "${row.inversionistaRaw}". Debe importarse o crearse primero como cliente.`,
          });
          continue;
        }

        // VALIDACIÓN ESTRICTA: NO AUTO-CREAR FIDEICOMISOS
        const fidNameNorm = normalizeText(row.fideicomisoRaw);
        const fid = fideicomisoMap.get(fidNameNorm);
        if (!fid) {
          errores.push({
            fila: row.fila,
            inversionista: `${matchedCliente.persona.nombres} ${matchedCliente.persona.apellidos}`,
            motivo: `El fideicomiso "${row.fideicomisoRaw.trim()}" no existe en el Catálogo Oficial. El administrador debe crearlo previamente en el Catálogo de Fideicomisos.`,
          });
          continue;
        }

        if (row.montoNumerico <= 0) {
          errores.push({
            fila: row.fila,
            inversionista: `${matchedCliente.persona.nombres} ${matchedCliente.persona.apellidos}`,
            motivo: `Monto inválido (${row.montoRaw || '0'}).`,
          });
          continue;
        }

        let fichaMadreId = matchedCliente.fichaMadre?.id;
        if (!fichaMadreId) {
          if (!defaultEmpleado) {
            throw new BadRequestException('No hay asesores/empleados registrados para crear el expediente.');
          }
          const year = new Date().getFullYear();
          const count = await this.prisma.fichaMadre.count();
          const codigo = `FM-${year}-${String(count + 1).padStart(6, '0')}`;
          const nuevaFicha = await this.prisma.fichaMadre.create({
            data: {
              codigo,
              clienteId: matchedCliente.id,
              empleadoId: defaultEmpleado.id,
              estado: 'PENDIENTE',
            },
          });
          fichaMadreId = nuevaFicha.id;
        }

        const existente = await this.prisma.inversionFideicomiso.findFirst({
          where: {
            fichaMadreId,
            fideicomisoId: fid.id,
          },
        });

        if (existente) {
          await this.updateInversion(existente.id, {
            monto: row.montoNumerico > 0 ? row.montoNumerico : Number(existente.monto),
            moneda: row.moneda,
            tasaInteres: row.tasaAnualRaw || existente.tasaInteres || '10 %',
            vencimiento: row.vencimientoRaw || existente.vencimiento || undefined,
            correoOpCoril: row.correoOpCoril || existente.correoOpCoril || undefined,
            correoOpCorfid: row.correoOpCorfid || existente.correoOpCorfid || undefined,
            enlaceCronograma: row.enlaceCronograma || existente.enlaceCronograma || undefined,
          });

          exitosos.push({
            fila: row.fila,
            inversionista: `${matchedCliente.persona.nombres} ${matchedCliente.persona.apellidos}`,
            fideicomiso: fid.nombre,
            monto: row.montoNumerico > 0 ? row.montoNumerico : Number(existente.monto),
            moneda: row.moneda,
            tasa: row.tasaAnualRaw,
            vencimiento: row.vencimientoRaw,
            accion: 'ACTUALIZADO',
          });
        } else {
          await this.asociarInversion({
            fichaMadreId,
            fideicomisoId: fid.id,
            monto: row.montoNumerico,
            moneda: row.moneda,
            tasaInteres: row.tasaAnualRaw || fid.tasaInteresDefault || '10 %',
            vencimiento: row.vencimientoRaw,
            correoOpCoril: row.correoOpCoril || fid.correoOpCorilDefault || 'operaciones@grupocoril.com',
            correoOpCorfid: row.correoOpCorfid || fid.correoOpCorfidDefault || 'operaciones@corfid.com.pe',
            enlaceCronograma: row.enlaceCronograma,
          });

          exitosos.push({
            fila: row.fila,
            inversionista: `${matchedCliente.persona.nombres} ${matchedCliente.persona.apellidos}`,
            fideicomiso: fid.nombre,
            monto: row.montoNumerico,
            moneda: row.moneda,
            tasa: row.tasaAnualRaw,
            vencimiento: row.vencimientoRaw,
            accion: 'CREADO',
          });
        }
      } catch (err: any) {
        errores.push({
          fila: row.fila,
          inversionista: row.inversionistaRaw,
          motivo: err.message || 'Error desconocido al procesar la fila',
        });
      }
    }

    return {
      totalFilas: rawRows.length,
      totalExitosos: exitosos.length,
      totalErrores: errores.length,
      exitosos,
      errores,
    };
  }

  /**
   * Parsea fechas de vencimiento en formatos comunes (DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD)
   */
  private parseVencimientoDate(raw?: string | null): Date | null {
    if (!raw) return null;
    const s = raw.trim();
    if (!s) return null;

    let year = 0;
    let month = 0;
    let day = 0;

    // YYYY-MM-DD o YYYY/MM/DD
    let m = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
    if (m) {
      year = parseInt(m[1], 10);
      month = parseInt(m[2], 10);
      day = parseInt(m[3], 10);
    } else {
      // DD/MM/YYYY, DD-MM-YYYY o DD/MM/YY
      m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
      if (!m) return null;
      day = parseInt(m[1], 10);
      month = parseInt(m[2], 10);
      year = parseInt(m[3], 10);
      if (year < 100) year += 2000;
    }

    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() !== month - 1 ||
      d.getUTCDate() !== day
    ) {
      return null;
    }
    return d;
  }

  /**
   * Resumen ejecutivo para el Panel Principal (Vencimientos, Capital, Cartera y Ampliaciones)
   */
  async getDashboardResumen() {
    const [fichas, fideicomisosActivos, inversiones, ampliaciones] = await Promise.all([
      this.prisma.fichaMadre.findMany({
        select: { id: true, estado: true },
      }),
      this.prisma.fideicomiso.findMany({
        where: { activo: true },
        select: { id: true, nombre: true },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.inversionFideicomiso.findMany({
        where: { estado: { not: 'CANCELADO' } },
        include: {
          fideicomiso: { select: { id: true, nombre: true } },
          fichaMadre: {
            select: {
              id: true,
              codigo: true,
              cliente: {
                select: {
                  persona: {
                    select: {
                      nombres: true,
                      apellidos: true,
                      tipoDocumento: true,
                      numeroDocumento: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.ampliacionInversion.findMany({
        where: { estado: { not: 'CANCELADO' } },
        include: {
          inversionFideicomiso: {
            select: { moneda: true },
          },
        },
      }),
    ]);

    const expedientes = {
      total: fichas.length,
      pendientes: fichas.filter((f) => f.estado === 'PENDIENTE').length,
      enRevision: fichas.filter(
        (f) => f.estado === 'EN_REVISION' || f.estado === 'EN_PROCESO',
      ).length,
      aprobadas: fichas.filter((f) => f.estado === 'APROBADA').length,
      completadas: fichas.filter((f) => f.estado === 'COMPLETADA').length,
      rechazadas: fichas.filter((f) => f.estado === 'RECHAZADA').length,
    };

    const now = new Date();
    const hoyUtc = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const msPerDay = 86_400_000;

    let totalInvertidoUSD = 0;
    let totalInvertidoPEN = 0;
    let inversionesUSDCount = 0;
    let inversionesPENCount = 0;
    let sinCronograma = 0;
    const inversionistasSet = new Set<string>();
    const inversionistasUSDSet = new Set<string>();
    const inversionistasPENSet = new Set<string>();

    const fidMap = new Map<
      string,
      {
        fideicomisoId: string;
        nombre: string;
        inversionesCount: number;
        inversionistasSet: Set<string>;
        montoUSD: number;
        montoPEN: number;
      }
    >();

    for (const f of fideicomisosActivos) {
      fidMap.set(f.id, {
        fideicomisoId: f.id,
        nombre: f.nombre,
        inversionesCount: 0,
        inversionistasSet: new Set<string>(),
        montoUSD: 0,
        montoPEN: 0,
      });
    }

    const clienteMap = new Map<
      string,
      {
        fichaMadreId: string;
        codigoExpediente: string;
        nombre: string;
        documento: string;
        fideicomisosSet: Set<string>;
        inversionesCount: number;
        montoUSD: number;
        montoPEN: number;
      }
    >();

    type TramoVencimiento =
      | 'VENCIDA'
      | 'PROX_30'
      | 'PROX_60'
      | 'PROX_90'
      | 'VIGENTE'
      | 'SIN_FECHA';

    const emptyBucket = () => ({
      count: 0,
      personasSet: new Set<string>(),
      montoUSD: 0,
      montoPEN: 0,
    });

    const buckets = {
      VENCIDA: emptyBucket(),
      PROX_30: emptyBucket(),
      PROX_60: emptyBucket(),
      PROX_90: emptyBucket(),
      VIGENTE: emptyBucket(),
      SIN_FECHA: emptyBucket(),
    };

    const personasUrgentesSet = new Set<string>();
    const vencimientosItems: Array<{
      id: string;
      fichaMadreId: string;
      codigoExpediente: string;
      inversionistaNombre: string;
      documento: string;
      fideicomisoNombre: string;
      moneda: string;
      monto: number;
      vencimientoRaw: string;
      fechaVencimientoIso: string | null;
      diasRestantes: number | null;
      tramo: TramoVencimiento;
      estado: string;
    }> = [];

    for (const inv of inversiones) {
      const montoNum = Number(inv.monto || 0);
      const isPEN = String(inv.moneda || '').toUpperCase() === 'PEN';
      const monedaNorm = isPEN ? 'PEN' : 'USD';

      if (isPEN) {
        totalInvertidoPEN += montoNum;
        inversionesPENCount += 1;
        inversionistasPENSet.add(inv.fichaMadreId);
      } else {
        totalInvertidoUSD += montoNum;
        inversionesUSDCount += 1;
        inversionistasUSDSet.add(inv.fichaMadreId);
      }

      if (!inv.enlaceCronograma || !inv.enlaceCronograma.trim()) {
        sinCronograma += 1;
      }

      inversionistasSet.add(inv.fichaMadreId);

      // Distribución por fideicomiso
      const fidId = inv.fideicomiso.id;
      let fidEntry = fidMap.get(fidId);
      if (!fidEntry) {
        fidEntry = {
          fideicomisoId: fidId,
          nombre: inv.fideicomiso.nombre,
          inversionesCount: 0,
          inversionistasSet: new Set<string>(),
          montoUSD: 0,
          montoPEN: 0,
        };
        fidMap.set(fidId, fidEntry);
      }
      fidEntry.inversionesCount += 1;
      fidEntry.inversionistasSet.add(inv.fichaMadreId);
      if (isPEN) {
        fidEntry.montoPEN += montoNum;
      } else {
        fidEntry.montoUSD += montoNum;
      }

      // Clasificación de vencimiento
      const fechaVenc = this.parseVencimientoDate(inv.vencimiento);
      let diasRestantes: number | null = null;
      let tramo: TramoVencimiento = 'SIN_FECHA';

      if (fechaVenc) {
        diasRestantes = Math.round((fechaVenc.getTime() - hoyUtc) / msPerDay);
        if (diasRestantes < 0) tramo = 'VENCIDA';
        else if (diasRestantes <= 30) tramo = 'PROX_30';
        else if (diasRestantes <= 60) tramo = 'PROX_60';
        else if (diasRestantes <= 90) tramo = 'PROX_90';
        else tramo = 'VIGENTE';
      }

      const b = buckets[tramo];
      b.count += 1;
      b.personasSet.add(inv.fichaMadreId);
      if (isPEN) b.montoPEN += montoNum;
      else b.montoUSD += montoNum;

      if (tramo === 'VENCIDA' || tramo === 'PROX_30') {
        personasUrgentesSet.add(inv.fichaMadreId);
      }

      const p = inv.fichaMadre?.cliente?.persona;
      const inversionistaNombre = p
        ? `${p.nombres} ${p.apellidos}`.trim()
        : 'Inversionista';
      const documento = p ? `${p.tipoDocumento} ${p.numeroDocumento}` : '';

      // Acumulado por cliente para Top 5
      let clienteEntry = clienteMap.get(inv.fichaMadreId);
      if (!clienteEntry) {
        clienteEntry = {
          fichaMadreId: inv.fichaMadreId,
          codigoExpediente: inv.fichaMadre?.codigo || '',
          nombre: inversionistaNombre,
          documento,
          fideicomisosSet: new Set<string>(),
          inversionesCount: 0,
          montoUSD: 0,
          montoPEN: 0,
        };
        clienteMap.set(inv.fichaMadreId, clienteEntry);
      }
      clienteEntry.fideicomisosSet.add(inv.fideicomiso.nombre);
      clienteEntry.inversionesCount += 1;
      if (isPEN) clienteEntry.montoPEN += montoNum;
      else clienteEntry.montoUSD += montoNum;

      vencimientosItems.push({
        id: inv.id,
        fichaMadreId: inv.fichaMadreId,
        codigoExpediente: inv.fichaMadre?.codigo || '',
        inversionistaNombre,
        documento,
        fideicomisoNombre: inv.fideicomiso.nombre,
        moneda: monedaNorm,
        monto: montoNum,
        vencimientoRaw: inv.vencimiento || '',
        fechaVencimientoIso: fechaVenc ? fechaVenc.toISOString().slice(0, 10) : null,
        diasRestantes,
        tramo,
        estado: inv.estado,
      });
    }

    // Ordenar vencimientos: primero los que tienen fecha (más cercanos/vencidos primero), luego sin fecha
    vencimientosItems.sort((a, b) => {
      if (a.diasRestantes !== null && b.diasRestantes !== null) {
        return a.diasRestantes - b.diasRestantes;
      }
      if (a.diasRestantes !== null) return -1;
      if (b.diasRestantes !== null) return 1;
      return b.monto - a.monto;
    });

    const distribucionFideicomisos = Array.from(fidMap.values())
      .map((f) => ({
        fideicomisoId: f.fideicomisoId,
        nombre: f.nombre,
        inversionesCount: f.inversionesCount,
        inversionistasCount: f.inversionistasSet.size,
        montoUSD: Math.round(f.montoUSD * 100) / 100,
        montoPEN: Math.round(f.montoPEN * 100) / 100,
        porcentajeUSD:
          totalInvertidoUSD > 0
            ? Math.round((f.montoUSD / totalInvertidoUSD) * 1000) / 10
            : 0,
        porcentajePEN:
          totalInvertidoPEN > 0
            ? Math.round((f.montoPEN / totalInvertidoPEN) * 1000) / 10
            : 0,
      }))
      .sort(
        (a, b) =>
          b.inversionistasCount - a.inversionistasCount ||
          b.montoUSD + b.montoPEN / 3.75 - (a.montoUSD + a.montoPEN / 3.75),
      );

    const totalEquivalenteUSD = totalInvertidoUSD + totalInvertidoPEN / 3.75;
    const monedas = {
      usd: {
        monto: Math.round(totalInvertidoUSD * 100) / 100,
        inversiones: inversionesUSDCount,
        inversionistas: inversionistasUSDSet.size,
        porcentaje:
          totalEquivalenteUSD > 0
            ? Math.round((totalInvertidoUSD / totalEquivalenteUSD) * 1000) / 10
            : 0,
      },
      pen: {
        monto: Math.round(totalInvertidoPEN * 100) / 100,
        inversiones: inversionesPENCount,
        inversionistas: inversionistasPENSet.size,
        porcentaje:
          totalEquivalenteUSD > 0
            ? Math.round(
                ((totalInvertidoPEN / 3.75) / totalEquivalenteUSD) * 1000,
              ) / 10
            : 0,
      },
    };

    const topInversionistas = Array.from(clienteMap.values())
      .map((c) => {
        const montoEquivalenteUSD =
          Math.round((c.montoUSD + c.montoPEN / 3.75) * 100) / 100;
        return {
          fichaMadreId: c.fichaMadreId,
          codigoExpediente: c.codigoExpediente,
          nombre: c.nombre,
          documento: c.documento,
          fideicomisosCount: c.fideicomisosSet.size,
          fideicomisos: Array.from(c.fideicomisosSet),
          inversionesCount: c.inversionesCount,
          montoUSD: Math.round(c.montoUSD * 100) / 100,
          montoPEN: Math.round(c.montoPEN * 100) / 100,
          montoEquivalenteUSD,
        };
      })
      .sort((a, b) => b.montoEquivalenteUSD - a.montoEquivalenteUSD)
      .slice(0, 5);

    // Resumen de ampliaciones
    const mesActual = now.getUTCMonth();
    const anioActual = now.getUTCFullYear();
    let ampPendientes = 0;
    let ampFirmadas = 0;
    let montoAmpliadoUSD = 0;
    let montoAmpliadoPEN = 0;
    let delMesCount = 0;
    let delMesUSD = 0;
    let delMesPEN = 0;

    for (const amp of ampliaciones) {
      const mAmp = Number(amp.montoAmpliacion || 0);
      const isPEN =
        String(amp.inversionFideicomiso?.moneda || '').toUpperCase() === 'PEN';

      if (amp.estado === 'FIRMADO') ampFirmadas += 1;
      else ampPendientes += 1;

      if (isPEN) montoAmpliadoPEN += mAmp;
      else montoAmpliadoUSD += mAmp;

      const fs = amp.fechaSolicitud ? new Date(amp.fechaSolicitud) : null;
      if (
        fs &&
        fs.getUTCMonth() === mesActual &&
        fs.getUTCFullYear() === anioActual
      ) {
        delMesCount += 1;
        if (isPEN) delMesPEN += mAmp;
        else delMesUSD += mAmp;
      }
    }

    const serializeBucket = (b: ReturnType<typeof emptyBucket>) => ({
      count: b.count,
      personas: b.personasSet.size,
      montoUSD: Math.round(b.montoUSD * 100) / 100,
      montoPEN: Math.round(b.montoPEN * 100) / 100,
    });

    return {
      expedientes,
      cartera: {
        totalInvertidoUSD: Math.round(totalInvertidoUSD * 100) / 100,
        totalInvertidoPEN: Math.round(totalInvertidoPEN * 100) / 100,
        totalInversiones: inversiones.length,
        inversionistasActivos: inversionistasSet.size,
        sinCronograma,
        distribucionFideicomisos,
        monedas,
        topInversionistas,
      },
      ampliaciones: {
        total: ampliaciones.length,
        pendientes: ampPendientes,
        firmadas: ampFirmadas,
        montoAmpliadoUSD: Math.round(montoAmpliadoUSD * 100) / 100,
        montoAmpliadoPEN: Math.round(montoAmpliadoPEN * 100) / 100,
        delMesCount,
        delMesUSD: Math.round(delMesUSD * 100) / 100,
        delMesPEN: Math.round(delMesPEN * 100) / 100,
      },
      vencimientos: {
        personasUrgentes: personasUrgentesSet.size,
        resumen: {
          vencidas: serializeBucket(buckets.VENCIDA),
          proximos30: serializeBucket(buckets.PROX_30),
          proximos60: serializeBucket(buckets.PROX_60),
          proximos90: serializeBucket(buckets.PROX_90),
          vigentes: serializeBucket(buckets.VIGENTE),
          sinFecha: serializeBucket(buckets.SIN_FECHA),
        },
        items: vencimientosItems,
      },
    };
  }
}
