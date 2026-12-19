#include "Online/ZSPingProbe.h"
#include "ZekkStrike.h"
#include "Sockets.h"
#include "SocketSubsystem.h"
#include "IPAddress.h"
#include "Common/UdpSocketBuilder.h"
#include "HAL/PlatformTime.h"

namespace
{
	constexpr uint32 MagicQuery = 0x5150535A; // "ZSPQ"
	constexpr uint32 MagicReply = 0x5250535A; // "ZSPR"

	struct FProbePacket
	{
		uint32 Magic = 0;
		uint32 Nonce = 0;
		double SentAt = 0.0; // the sender's own clock, echoed back untouched
	};
}

void UZSPingProbe::Deinitialize()
{
	Stop();
	Super::Deinitialize();
}

FString UZSPingProbe::CleanIp(const FString& Address)
{
	FString Ip = Address.TrimStartAndEnd();
	if (Ip.StartsWith(TEXT("[")))
	{
		int32 Close = INDEX_NONE;
		if (Ip.FindChar(TEXT(']'), Close))
		{
			Ip = Ip.Mid(1, Close - 1);
		}
	}
	else
	{
		// "1.2.3.4:7777" -> "1.2.3.4" (a bare v6 address has several colons: leave it)
		int32 First = INDEX_NONE, Last = INDEX_NONE;
		Ip.FindChar(TEXT(':'), First);
		Ip.FindLastChar(TEXT(':'), Last);
		if (First != INDEX_NONE && First == Last)
		{
			Ip = Ip.Left(First);
		}
	}
	if (Ip.StartsWith(TEXT("::ffff:"), ESearchCase::IgnoreCase))
	{
		Ip = Ip.Mid(7);
	}
	return Ip;
}

int32 UZSPingProbe::Start()
{
	if (Socket)
	{
		return Port;
	}
	for (int32 Offset = 0; Offset < PortRange && !Socket; ++Offset)
	{
		const int32 Try = BasePort + Offset;
		Socket = FUdpSocketBuilder(TEXT("ZSPingProbe"))
			.AsNonBlocking()
			.BoundToPort(static_cast<uint16>(Try))
			.WithReceiveBufferSize(64 * 1024)
			.WithSendBufferSize(64 * 1024)
			.Build();
		if (Socket)
		{
			Port = Try;
		}
	}
	if (!Socket)
	{
		UE_LOG(LogZekk, Warning, TEXT("Ping probe: no free UDP port in %d-%d"), BasePort, BasePort + PortRange - 1);
		Port = 0;
		return 0;
	}
	TickHandle = FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateUObject(this, &UZSPingProbe::TickProbe), 0.f);
	UE_LOG(LogZekk, Log, TEXT("Ping probe: listening on UDP %d"), Port);
	return Port;
}

void UZSPingProbe::Stop()
{
	if (TickHandle.IsValid())
	{
		FTSTicker::GetCoreTicker().RemoveTicker(TickHandle);
		TickHandle.Reset();
	}
	if (Socket)
	{
		Socket->Close();
		if (ISocketSubsystem* Sockets = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM))
		{
			Sockets->DestroySocket(Socket);
		}
		Socket = nullptr;
	}
	Port = 0;
	Targets.Reset();
}

void UZSPingProbe::ProbeTargets(const TArray<FString>& InTargets)
{
	Targets.Reset();
	ISocketSubsystem* Sockets = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
	if (!Socket || !Sockets)
	{
		return;
	}
	const double Now = FPlatformTime::Seconds();
	for (const FString& Address : InTargets)
	{
		FTarget& T = Targets.AddDefaulted_GetRef();
		T.Address = Address;
		T.Nonce = static_cast<uint32>(FMath::Rand()) ^ (static_cast<uint32>(Targets.Num()) << 24) ^ static_cast<uint32>(Now * 1000.0);
		T.NextSend = Now + 0.02 * Targets.Num();

		FString Ip, PortText;
		if (!Address.Split(TEXT(":"), &Ip, &PortText, ESearchCase::IgnoreCase, ESearchDir::FromEnd))
		{
			continue;
		}
		const int32 TargetPort = FCString::Atoi(*PortText);
		TSharedRef<FInternetAddr> Addr = Sockets->CreateInternetAddr();
		bool bValid = false;
		Addr->SetIp(*CleanIp(Ip), bValid);
		if (!bValid || TargetPort <= 0)
		{
			continue;
		}
		Addr->SetPort(TargetPort);
		T.Addr = Addr;
	}
}

float UZSPingProbe::GetResult(const FString& Target) const
{
	for (const FTarget& T : Targets)
	{
		if (T.Address == Target)
		{
			return T.BestMs;
		}
	}
	return -1.f;
}

void UZSPingProbe::SendProbe(int32 Index)
{
	FTarget& T = Targets[Index];
	FProbePacket Packet;
	Packet.Magic = MagicQuery;
	Packet.Nonce = T.Nonce;
	Packet.SentAt = FPlatformTime::Seconds();
	int32 Sent = 0;
	Socket->SendTo(reinterpret_cast<const uint8*>(&Packet), sizeof(Packet), Sent, *T.Addr);
	++T.Sent;
	T.NextSend = Packet.SentAt + ProbeInterval;
}

bool UZSPingProbe::TickProbe(float DeltaTime)
{
	ISocketSubsystem* Sockets = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
	if (!Socket || !Sockets)
	{
		return true;
	}
	uint8 Buffer[64];
	uint32 PendingSize = 0;
	int32 Guard = 0;
	while (Socket->HasPendingData(PendingSize) && Guard++ < 256)
	{
		TSharedRef<FInternetAddr> From = Sockets->CreateInternetAddr();
		int32 Read = 0;
		if (!Socket->RecvFrom(Buffer, sizeof(Buffer), Read, *From))
		{
			break;
		}
		if (Read != static_cast<int32>(sizeof(FProbePacket)))
		{
			continue;
		}
		FProbePacket Packet;
		FMemory::Memcpy(&Packet, Buffer, sizeof(Packet));
		if (Packet.Magic == MagicQuery)
		{
			// Someone measuring us: bounce it straight back.
			Packet.Magic = MagicReply;
			int32 Sent = 0;
			Socket->SendTo(reinterpret_cast<const uint8*>(&Packet), sizeof(Packet), Sent, *From);
		}
		else if (Packet.Magic == MagicReply)
		{
			const float Ms = static_cast<float>((FPlatformTime::Seconds() - Packet.SentAt) * 1000.0);
			for (FTarget& T : Targets)
			{
				if (T.Nonce == Packet.Nonce && Ms >= 0.f && Ms < 2000.f && (T.BestMs < 0.f || Ms < T.BestMs))
				{
					T.BestMs = Ms;
				}
			}
		}
	}

	const double Now = FPlatformTime::Seconds();
	for (int32 Index = 0; Index < Targets.Num(); ++Index)
	{
		const FTarget& T = Targets[Index];
		if (T.Addr.IsValid() && T.Sent < ProbesPerTarget && Now >= T.NextSend)
		{
			SendProbe(Index);
		}
	}
	return true;
}
