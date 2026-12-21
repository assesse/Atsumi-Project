param([switch]$InitOnly,[string]$Address='auto',[int]$Port=47631)
$ErrorActionPreference='Stop'
$state=Join-Path $env:LOCALAPPDATA 'AtsumiMobileLibrary'
[void][IO.Directory]::CreateDirectory($state)
$directory=[IO.DirectoryInfo]::new($state)
$acl=[IO.FileSystemAclExtensions]::GetAccessControl($directory,[Security.AccessControl.AccessControlSections]::Access)
$acl.SetAccessRuleProtection($true,$false)
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
$rule=[Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
$acl.SetAccessRule($rule)
[IO.FileSystemAclExtensions]::SetAccessControl($directory,$acl)
$keyFile=Join-Path $state 'pc.key'
$certFile=Join-Path $state 'pc.crt'
if(!(Test-Path $keyFile) -and !(Test-Path $certFile)) {
  $rsa=[Security.Cryptography.RSA]::Create(2048)
  $req=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Atsumi Mobile Library',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddYears(5))
  try {
    [IO.File]::WriteAllText($keyFile,$rsa.ExportPkcs8PrivateKeyPem())
    [IO.File]::WriteAllText($certFile,$cert.ExportCertificatePem())
  } finally { $cert.Dispose();$rsa.Dispose() }
}
if(!(Test-Path $keyFile) -or !(Test-Path $certFile)){throw 'PC 등록 키와 인증서를 확인해 주세요.'}
if($InitOnly){return}
& node (Join-Path $PSScriptRoot 'pc-manager.mjs') start $Address $Port
if($LASTEXITCODE -ne 0){throw '공유를 시작할 수 없습니다.'}
& node (Join-Path $PSScriptRoot 'manage.mjs') invite
if($LASTEXITCODE -eq 0){Write-Host "호환용 연결 파일: $state\Atsumi 연결.json"}
Write-Host '공유가 백그라운드에서 실행됩니다. 설정 > 모바일 연결에서 관리할 수 있습니다.'
