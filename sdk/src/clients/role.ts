import type { TerrosApiClient } from '@terros-inc/connect-common'
import type {
  RoleAddInput,
  RoleAddSuccess,
  RoleMemberAddInput,
  RoleMemberAddSuccess,
  RoleMemberRemoveInput,
  RoleMemberRemoveSuccess,
  RoleRemoveInput,
  RoleRemoveSuccess,
  RoleUpdateInput,
  RoleUpdateSuccess,
} from '../models'

export class RoleClient {
  constructor(private readonly api: TerrosApiClient) {}

  add(input: RoleAddInput): Promise<RoleAddSuccess> {
    return this.api.call('role/add', input)
  }

  update(input: RoleUpdateInput): Promise<RoleUpdateSuccess> {
    return this.api.call('role/update', input)
  }

  remove(input: RoleRemoveInput): Promise<RoleRemoveSuccess> {
    return this.api.call('role/remove', input)
  }

  memberAdd(input: RoleMemberAddInput): Promise<RoleMemberAddSuccess> {
    return this.api.call('role/member/add', input)
  }

  memberRemove(input: RoleMemberRemoveInput): Promise<RoleMemberRemoveSuccess> {
    return this.api.call('role/member/remove', input)
  }
}
