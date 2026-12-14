import { IsString, IsEmail, IsOptional, IsIn, IsBoolean, Equals, MaxLength, Matches } from 'class-validator';

// Asuntos permitidos en el formulario de contacto
export const ASUNTOS_CONTACTO = [
    'informacion_general',
    'soporte_lanzadores',
    'soporte_usuario',
    'urgente_frenar_envio'
] as const;

export type AsuntoContacto = typeof ASUNTOS_CONTACTO[number];

// Validación de los datos recibidos desde el formulario de contacto
export class CrearContactoGeneralDto {

    @IsString()
    @Matches(/\S/, { message: 'Debes introducir tu nombre y apellidos.' })
    @MaxLength(150)
    nombre!: string;

    @IsString()
    @IsEmail()
    @MaxLength(254)
    email!: string;

    @IsOptional()
    @IsString()
    @MaxLength(30)
    telefono?: string;

    @IsString()
    @IsIn(ASUNTOS_CONTACTO)
    asunto!: AsuntoContacto;

    @IsString()
    @Matches(/\S/, { message: 'Debes introducir un mensaje.' })
    @MaxLength(500)
    mensaje!: string;

    @IsBoolean()
    @Equals(true, { message: 'Debes aceptar la política de privacidad.' })
    privacidad!: boolean;

    @IsString()
    @Matches(/\S/)
    @MaxLength(2048)
    turnstileToken!: string;
}