import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap() {

  const app = await NestFactory.create(AppModule);

  // Permitir la finalización ordenada de los servicios cuando se detiene el backend
  app.enableShutdownHooks();


  // Permitir peticiones desde el backoffice en desarrollo y en prod y desde la web comercial
  app.enableCors({
    origin: [
      'http://localhost:4200',
      'http://localhost:4201',
      'https://gestion-mi-despedida.netlify.app',
      'https://mi-despedida.netlify.app'
    ],
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-lanzador-session']
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true
    })
  );

  await app.listen(process.env.PORT ?? 3000);
}

void bootstrap();
