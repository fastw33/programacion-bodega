const jwt = require('jsonwebtoken')
const { HttpError } = require('../shared/errors')
const { areas, personalId } = require('../shared/validation')

const permissionPrefixes = {
  bodega: 'programacionBodega',
  servicios_generales: 'programacionServiciosGenerales',
  residuos_industriales: 'programacionResiduosIndustriales',
}

function parsePermissions(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Formato de permisos inválido')
  }
  return parsed
}

function authenticate(config) {
  return (req, res, next) => {
    try {
      const header = req.get('authorization') || ''
      if (header.length > 14000 || !/^Bearer [\w.-]+$/i.test(header)) throw new Error('Bearer inválido')
      const claims = jwt.verify(header.slice(7), config.WMS_JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: config.WMS_JWT_ISSUER,
        audience: config.WMS_JWT_AUDIENCE,
        clockTolerance: 5,
      })
      const ownId = personalId.safeParse(claims?.id_personal)
      if (!ownId.success || !Number.isSafeInteger(claims?.id_usuario) ||
          claims.id_usuario < 1 || !Number.isSafeInteger(claims.exp) ||
          typeof claims.debe_cambiar_password !== 'boolean' ||
          (claims.personal?.id_personal !== undefined && claims.personal.id_personal !== ownId.data)) {
        throw new Error('Sesión WMS inválida')
      }
      const permissions = parsePermissions(claims.permisos)
      if (claims.debe_cambiar_password) {
        return next(new HttpError(403, 'CAMBIO_DE_CLAVE', 'Cambie su clave en Genika para continuar.'))
      }
      req.actor = { id: ownId.data, permissions }
      return next()
    } catch {
      return next(new HttpError(401, 'SESION_INVALIDA', 'La sesión de Genika es inválida o venció.'))
    }
  }
}

const roles = ['Operador', 'Supervisor', 'Administrar', 'Gerencia']
// Las claves históricas de WMS se mantienen para los perfiles guardados.
// Administrar ahora solo permite consultar Maestras. Solo Supervisor puede escribir.
const managers = ['Supervisor']
const viewRoles = ['Supervisor', 'Gerencia']
const shiftRoles = ['Supervisor', 'Operador']
const masterRoles = ['Supervisor', 'Administrar']

function can(actor, area, requested) {
  const prefix = permissionPrefixes[area]
  if (!prefix) return false
  return actor.permissions.esAdmin === true ||
    requested.some(role => actor.permissions[prefix + role] === true)
}

function requireArea(actor, area, requested) {
  if (!can(actor, area, requested)) {
    throw new HttpError(403, 'SIN_PERMISO', 'No tiene permiso para esta operación en el área.')
  }
}

function profile(actor) {
  return {
    idPersonal: actor.id,
    areas: areas.map(area => ({ area, roles: roles.filter(role => can(actor, area, [role])) }))
      .filter(entry => entry.roles.length > 0),
  }
}

module.exports = { authenticate, can, requireArea, profile, managers, viewRoles, shiftRoles, masterRoles }
