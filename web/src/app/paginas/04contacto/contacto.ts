import { Component, ViewChild, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Turnstile } from '../../componentes/turnstile-recaptcha/turnstile';
import { enlaces } from '../../configuracion/enlaces';

@Component({
    selector: 'app-contacto',
    imports: [ReactiveFormsModule, RouterLink, Turnstile],
    templateUrl: './contacto.html',
    styleUrl: './contacto.scss'
})

export class Contacto {

    private readonly fb = inject(FormBuilder);
    private readonly http = inject(HttpClient);

    // Enlaces de navegación de la web comercial
    readonly enlaces = enlaces;

    // Estados del formulario y de la verificación de seguridad
    readonly intentoEnvio = signal(false);
    readonly mensajeFormulario = signal('');
    readonly turnstileToken = signal('');
    readonly enviando = signal(false);
    readonly errorEnvio = signal(false);

    @ViewChild(Turnstile)
    private turnstile?: Turnstile;

    // Campos y validaciones del formulario de contacto
    readonly formulario = this.fb.nonNullable.group({
        nombre: ['', [Validators.required, Validators.pattern(/\S/), Validators.maxLength(150)]],
        email: ['', [Validators.required, Validators.email, Validators.maxLength(254)]],
        telefono: ['', [Validators.maxLength(30)]],
        asunto: ['', [
            Validators.required,
            Validators.pattern(/^(informacion_general|soporte_lanzadores|soporte_usuario|urgente_frenar_envio)$/)
        ]],
        mensaje: ['', [Validators.required, Validators.pattern(/\S/), Validators.maxLength(500)]],
        privacidad: [false, Validators.requiredTrue]
    });

    // Comprobar si un campo contiene errores de validación
    campoInvalido(campo: keyof typeof this.formulario.controls): boolean {
        const control = this.formulario.controls[campo];
        return control.invalid && (control.touched || this.intentoEnvio());
    }

    // Actualizar el token de verificación de Cloudflare Turnstile
    actualizarTokenTurnstile(token: string): void {
        this.turnstileToken.set(token);
    }

    // Restablecer la verificación de seguridad para obtener un nuevo token
    reiniciarTurnstile(): void {
        this.turnstileToken.set('');
        this.turnstile?.reiniciar();
    }

    // Validar y enviar el formulario de contacto al backend
    async enviar(): Promise<void> {

        // Impedir envíos simultáneos desde el mismo formulario
        if (this.enviando()) return;

        this.intentoEnvio.set(true);
        this.mensajeFormulario.set('');
        this.errorEnvio.set(false);
        this.formulario.markAllAsTouched();

        if (this.formulario.invalid) {
            this.errorEnvio.set(true);
            this.mensajeFormulario.set('Revisa los campos del formulario antes de continuar.');
            return;
        }

        if (!this.turnstileToken()) {
            this.errorEnvio.set(true);
            this.mensajeFormulario.set('Debes completar la verificación de seguridad antes de continuar.');
            return;
        }

        // Preparar los datos que se enviarán al backend
        const valores = this.formulario.getRawValue();

        const datos = {
            nombre: valores.nombre.trim(),
            email: valores.email.trim(),
            telefono: valores.telefono.trim(),
            asunto: valores.asunto,
            mensaje: valores.mensaje.trim(),
            privacidad: valores.privacidad,
            turnstileToken: this.turnstileToken()
        };

        // Impedir modificaciones en el formulario durante el envío
        this.enviando.set(true);
        this.formulario.disable();

        try {

            const respuesta = await firstValueFrom(
                this.http.post<{ aceptada: boolean }>(
                    this.enlaces.contactoApi,
                    datos
                )
            );

            if (respuesta?.aceptada !== true) {
                throw new Error('No se ha podido confirmar el envío.');
            }

            // Limpiar el formulario solo cuando el backend confirme la aceptación del envío
            this.formulario.reset();
            this.intentoEnvio.set(false);

            if (datos.asunto === 'urgente_frenar_envio') {
                this.mensajeFormulario.set(
                    'Tu solicitud urgente se ha enviado correctamente. Recuerda que esta solicitud no detiene automáticamente una despedida en curso.'
                );
            } else {
                this.mensajeFormulario.set(
                    'Tu consulta se ha enviado correctamente. Gracias por ponerte en contacto con Mi Despedida. Te responderemos a la mayor brevedad posible.'
                );
            }

        } catch (error) {

            this.errorEnvio.set(true);

            if (error instanceof HttpErrorResponse) {

                switch (error.status) {

                    case 400:
                        this.mensajeFormulario.set('No se han podido validar los datos o la verificación de seguridad. Revisa el formulario y vuelve a intentarlo.');
                        break;

                    case 429:
                        this.mensajeFormulario.set('Se han realizado demasiadas solicitudes. Espera unos minutos antes de volver a intentarlo.');
                        break;

                    case 503:
                        this.mensajeFormulario.set('El servicio de contacto no está disponible temporalmente. Vuelve a intentarlo más adelante.');
                        break;

                    case 0:
                    case 502:
                    case 504:
                        this.mensajeFormulario.set('No se ha podido confirmar el envío de tu consulta. Es posible que se haya procesado. Evita repetir el envío inmediatamente.');
                        break;

                    default:
                        this.mensajeFormulario.set('No se ha podido confirmar el envío de tu consulta. Inténtalo más adelante.');
                }

            } else {
                this.mensajeFormulario.set('No se ha podido confirmar el envío de tu consulta.');
            }

        } finally {

            // Restablecer el formulario y obtener un nuevo token de seguridad
            this.formulario.enable();
            this.intentoEnvio.set(false);
            this.enviando.set(false);
            this.reiniciarTurnstile();
        }
    }
}