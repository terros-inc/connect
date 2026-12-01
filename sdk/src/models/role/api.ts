import type { ApiSuccess } from '@terros-inc/connect-common'
import type { RoleData, RoleId, UserId } from '../user'

export type UnsavedRole = Pick<RoleData, 'name'> & Partial<Pick<RoleData, 'roleType' | 'description' | 'assignment'>>

export type RoleAddInput = {
  role: UnsavedRole
}

export type RoleAddSuccess = ApiSuccess<{
  role: RoleData
}>

export type RoleUpdateInput = {
  role: RoleData
}

export type RoleUpdateSuccess = ApiSuccess<{
  role: RoleData
}>

export type RoleRemoveInput = {
  roleId: RoleId
  archive?: boolean
}

export type RoleRemoveSuccess = ApiSuccess

export type RoleMemberAddInput = {
  roleId: RoleId
  userId: UserId
}

export type RoleMemberAddSuccess = ApiSuccess

export type RoleMemberRemoveInput = {
  roleId: RoleId
  userId: UserId
}

export type RoleMemberRemoveSuccess = ApiSuccess
