import { IsString, IsNotEmpty, IsUUID, MinLength, IsOptional, IsEmail } from 'class-validator';

export class UpdateUsuarioSistemaDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Los nombres no pueden estar vacíos.' })
  nombres?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Los apellidos no pueden estar vacíos.' })
  apellidos?: string;

  @IsOptional()
  @IsEmail({}, { message: 'El correo debe tener un formato válido.' })
  correo?: string;

  @IsOptional()
  @IsString()
  telefono?: string;

  @IsOptional()
  @IsString()
  cargo?: string;

  @IsOptional()
  @IsString()
  area?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El rol debe ser un UUID válido.' })
  rolId?: string;

  @IsOptional()
  @IsString()
  @MinLength(3, { message: 'El nombre de usuario debe tener al menos 3 caracteres.' })
  username?: string;

  @IsOptional()
  @IsString()
  @MinLength(6, { message: 'La contraseña debe tener al menos 6 caracteres.' })
  password?: string;
}
