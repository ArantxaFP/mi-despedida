import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: [
            'src/**/*.spec.ts',
            'test/**/*.spec.ts',
            'test/**/*.e2e-spec.ts'
        ],
        clearMocks: true,
        restoreMocks: true,

        // Analizar la cobertura del código sin incluir el cliente generado de Prisma ni los propios archivos de pruebas
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts'],
            exclude: [
                'src/generated/**',
                'src/**/*.spec.ts',
                'src/**/*.e2e-spec.ts',
                'src/**/*.d.ts'
            ]
        }
    }
});