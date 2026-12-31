import { Global, Module } from '@nestjs/common';
import { PlatformDatabaseService } from './platform-database.service.js';

@Global()
@Module({
  providers: [PlatformDatabaseService],
  exports: [PlatformDatabaseService],
})
export class DatabaseModule {}
