import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { TrainersController } from '../trainers/trainers.controller.js';
import { MyPlansController } from './my-plans.controller.js';
import { PlanAssignmentsController } from './plan-assignments.controller.js';
import { TemplatesController } from './templates.controller.js';

describe('trainer and plan routes', () => {
  it('are all protected by the token guard', () => {
    const reflector = new Reflector();
    const controllers = [TrainersController, TemplatesController, PlanAssignmentsController, MyPlansController];
    for (const controller of controllers) {
      expect([controller.name, reflector.get(IS_PUBLIC_KEY, controller)]).toEqual([controller.name, undefined]);
      for (const name of Object.getOwnPropertyNames(controller.prototype).filter((n) => n !== 'constructor')) {
        const handler = (controller.prototype as Record<string, unknown>)[name];
        expect([controller.name, name, reflector.get(IS_PUBLIC_KEY, handler as never)]).toEqual([controller.name, name, undefined]);
      }
    }
  });
});
