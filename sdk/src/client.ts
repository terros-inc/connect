import { TerrosApiClient, type TerrosClientConfig } from '@terros-inc/connect-common'
import packageJson from '../package.json'
import {
  UserClient,
  AccountClient,
  ApiHistoryClient,
  AreaClient,
  CalendarClient,
  CompanyClient,
  ConnectClient,
  PlanClient,
  RoleClient,
  TeamClient,
} from './clients'

export class TerrosClient {
  readonly account: AccountClient
  readonly apiHistory: ApiHistoryClient
  readonly area: AreaClient
  readonly calendar: CalendarClient
  readonly company: CompanyClient
  readonly connect: ConnectClient
  readonly plan: PlanClient
  readonly role: RoleClient
  readonly team: TeamClient
  readonly user: UserClient

  constructor(config: Omit<TerrosClientConfig, 'accessToken'> = {}) {
    const api = new TerrosApiClient({
      ...config,
      analytics: {
        'Terros-App-Version': packageJson.version,
      },
    })
    this.account = new AccountClient(api)
    this.apiHistory = new ApiHistoryClient(api)
    this.area = new AreaClient(api)
    this.calendar = new CalendarClient(api)
    this.company = new CompanyClient(api)
    this.connect = new ConnectClient(api)
    this.plan = new PlanClient(api)
    this.role = new RoleClient(api)
    this.team = new TeamClient(api)
    this.user = new UserClient(api)
  }
}
