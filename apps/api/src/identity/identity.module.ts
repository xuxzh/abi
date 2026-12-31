import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { PasswordService } from './password.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';
import { RateLimitService } from './rate-limit.service.js';
import { SessionService } from './session.service.js';
import { SetupController } from './setup.controller.js';
import { SetupService } from './setup.service.js';

@Global()
@Module({
  controllers: [SetupController, AuthController],
  providers: [
    PasswordService,
    RateLimitService,
    RateLimitGuard,
    SessionService,
    AuthGuard,
    SetupService,
    AuthService,
  ],
  exports: [
    PasswordService,
    RateLimitService,
    RateLimitGuard,
    SessionService,
    AuthGuard,
    SetupService,
    AuthService,
  ],
})
export class IdentityModule {}
